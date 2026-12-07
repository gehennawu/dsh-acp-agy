window.__ModuleLoader__.load({
  id: 'dsh-acp-agy',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } = React

    /** Locale namespace owned by this plugin. */
    const NS = 'antigravityChat'
    /** Panel id shared by the sidebar launcher and the main-slot page. */
    const PANEL_ID = 'antigravity-chat'
    /** Host route base declared by host/routes.js. */
    const API = '/dsh-antigravity-chat'
    /** Official Antigravity CLI GitHub repository linked from the CLI version row. */
    const AGY_GITHUB_URL = 'https://github.com/google-antigravity/antigravity-cli'
    /** Official Antigravity install guide linked from the settings page. */
    const AGY_DOCS_URL = 'https://antigravity.google/docs/getting-started/#download-and-install'
    /** Key this bundle registers under on the Plugins page's bundle-configuration slot. */
    const SETTINGS_KEY = 'dsh-acp-agy'
    /** Coalesce bursts of ACP chunks, keeping a slower retry for network failures. */
    const POLL_UPDATE_MS = 350
    const POLL_RETRY_MS = 1200
    const POLL_TIMEOUT_MS = 22000
    const SIDEBAR_PROCESS_POLL_MS = 3000
    /** Pause background `/state` polling after this much panel inactivity while idle/ready. */
    const SYNC_IDLE_MS = 60000
    /** Quota ring geometry: one 40-unit view box around a 16-unit radius. */
    const USAGE_RING_CENTER = 20
    const USAGE_RING_RADIUS = 16
    /** Circumference of that radius, in view-box units. */
    const USAGE_RING_LENGTH = 2 * Math.PI * USAGE_RING_RADIUS
    /** Compact context-usage ring geometry: one 16-unit view box around a 6-unit radius. */
    const CONTEXT_RING_CENTER = 8
    const CONTEXT_RING_RADIUS = 6
    const CONTEXT_RING_LENGTH = 2 * Math.PI * CONTEXT_RING_RADIUS
    // #region mobile-layout-math
    /** A strip this small is a browser toolbar, not a soft keyboard. */
    const KEYBOARD_MIN_INSET = 96
    /** Below this measured room the anchored popover becomes a fixed sheet. */
    const MENU_SHEET_ROOM = 160
    /** Distance from the live edge that still counts as following output. */
    const STICK_THRESHOLD = 120

    /**
     * Height of the bottom strip a soft keyboard really covers.
     *
     * The visual viewport can be smaller than the layout viewport for two
     * reasons: the keyboard, or pinch zoom. Only the keyboard should reserve
     * space, and it must reserve all of it — clamping here is what leaves the
     * send row under the keyboard in short landscape windows. `offsetTop`
     * subtracts any visual-viewport pan the browser already performed.
     * @param {number} layoutHeight - `window.innerHeight`.
     * @param {{scale?: number, offsetTop?: number, height?: number}} visualViewport - `window.visualViewport`.
     * @returns {number} covered pixels, or 0 for no keyboard.
     */
    function keyboardInsetFor(layoutHeight, visualViewport) {
      if (!Number.isFinite(layoutHeight) || layoutHeight <= 0) return 0
      if (visualViewport === null || typeof visualViewport !== 'object') return 0
      const scale = typeof visualViewport.scale === 'number' ? visualViewport.scale : 1
      if (scale > 1.01) return 0
      const offsetTop = typeof visualViewport.offsetTop === 'number' ? visualViewport.offsetTop : 0
      const height = typeof visualViewport.height === 'number' ? visualViewport.height : layoutHeight
      if (!Number.isFinite(offsetTop) || !Number.isFinite(height) || height <= 0) return 0
      const obscured = Math.max(0, Math.round(layoutHeight - offsetTop - height))
      return obscured > KEYBOARD_MIN_INSET ? obscured : 0
    }

    /**
     * Vertical room between the page top and the composer top, less the menu
     * gap and a small top margin. Page-relative space keeps the menu below the
     * Host drawer/toggle strip instead of covering it.
     * @param {number} pageTop - page `getBoundingClientRect().top`.
     * @param {number} composerTop - composer `getBoundingClientRect().top`.
     * @returns {number} available pixels, never negative.
     */
    function menuRoomFor(pageTop, composerTop) {
      if (!Number.isFinite(pageTop) || !Number.isFinite(composerTop)) return 0
      return Math.max(0, Math.round(composerTop - pageTop) - 18)
    }

    /**
     * Whether the measured room is too small for an anchored popover.
     * @param {number} room - measured menu room.
     * @returns {boolean} true when the fixed sheet fallback is needed.
     */
    function menuSheetFor(room) {
      return room < MENU_SHEET_ROOM
    }

    /**
     * Whether the transcript is close enough to its live edge to follow output.
     * @param {number} scrollHeight - region scroll height.
     * @param {number} scrollTop - region scroll offset.
     * @param {number} clientHeight - region viewport height.
     * @returns {boolean} true when already sticky.
     */
    function isStickyFor(scrollHeight, scrollTop, clientHeight) {
      if (!Number.isFinite(scrollHeight) || !Number.isFinite(scrollTop) || !Number.isFinite(clientHeight)) return false
      return scrollHeight - scrollTop - clientHeight <= STICK_THRESHOLD
    }
    // #endregion mobile-layout-math

    // #region sync-idle-math
    /**
     * Whether background `/state` polling may pause right now.
     * Never pause during initial load or while a turn, handshake, permission
     * request or explicit action is active.
     * @param {{visible: boolean, snapshotReady: boolean, working: boolean, connecting: boolean, permissionWaiting: boolean, pending: boolean, resumeBusy: boolean}} state - current page activity flags.
     * @returns {boolean} true when idle/hidden sync pause is allowed.
     */
    function canPauseSync(state) {
      if (!state || state.visible !== true || state.snapshotReady !== true) return false
      if (state.working || state.connecting || state.permissionWaiting || state.elicitationWaiting || state.pending || state.resumeBusy) return false
      return true
    }

    /**
     * Remaining milliseconds before background `/state` polling should pause,
     * or `0` when it should pause immediately due to visibility or idle expiry.
     * @param {{visible: boolean, snapshotReady: boolean, working: boolean, connecting: boolean, permissionWaiting: boolean, pending: boolean, resumeBusy: boolean, hidden?: boolean, now?: number, lastActivityAt?: number, idleMs?: number}} input - evaluation input.
     * @returns {number | null} ms until pause, `0` to pause immediately, or `null` when active.
     */
    function syncPauseDelayMs(input) {
      if (!canPauseSync(input)) return null
      if (input.hidden === true) return 0
      const idleMs = Number.isFinite(input.idleMs) && input.idleMs > 0 ? input.idleMs : SYNC_IDLE_MS
      const lastAt = Number.isFinite(input.lastActivityAt) ? input.lastActivityAt : 0
      const now = Number.isFinite(input.now) ? input.now : Date.now()
      const remaining = idleMs - Math.max(0, now - lastAt)
      return remaining <= 0 ? 0 : remaining
    }

    /**
     * Normalize the host's resumable idle-session marker from `/state`.
     * @param {unknown} raw - `snapshot.idleSession`.
     * @returns {{sessionId: string, directory: string, title: string | null} | null} normalized marker, or null.
     */
    function normalizeIdleSession(raw) {
      if (typeof raw !== 'object' || raw === null) return null
      const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() !== '' ? raw.sessionId : ''
      const directory = typeof raw.directory === 'string' && raw.directory.trim() !== '' ? raw.directory : ''
      if (sessionId === '' || directory === '') return null
      const title = typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title.trim() : null
      return { sessionId, directory, title }
    }
    // #endregion sync-idle-math

    // #region diagnostics-format
    /** Poll cadence for the runtime panel; only runs while it is open. */
    const DIAG_POLL_MS = 2000

    /**
     * Format bytes as megabytes with one decimal.
     * @param {unknown} bytes - byte count.
     * @returns {string} "12.3 MB", or an em dash when unusable.
     */
    function formatMegabytes(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—'
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    }

    /**
     * Format a millisecond duration as mm:ss.
     * @param {unknown} ms - elapsed milliseconds.
     * @returns {string} "05:07", or an em dash when unusable.
     */
    function formatDurationMs(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
      const total = Math.floor(ms / 1000)
      const minutes = Math.floor(total / 60)
      const seconds = total % 60
      return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    }

    /** How long a launch call may sit without an update before the panel hints at a stall. */
    const SUBAGENT_STUCK_MS = 10 * 60 * 1000

    /**
     * Read the subagent launches recorded across one transcript.
     *
     * This is the degraded view for agents that do not expose ACP v1 child
     * sessions; it reads the bounded launch facts the Host kept on each tool
     * call. A finished launch call means the spawn returned, not that the child
     * finished, so `dispatched` stays distinct from a success claim. `stuck` and
     * `unconfirmed` are display heuristics driven by the call's own status and
     * silence, never an agent-reported health state.
     * @param {Array<object>} transcript - live or stored transcript entries.
     * @param {number} now - render instant in epoch milliseconds.
     * @returns {Array<object>} bounded rows, oldest first.
     */
    function collectSubagentRows(transcript, now) {
      const rows = []
      for (const entry of Array.isArray(transcript) ? transcript : []) {
        const tools = entry !== null && typeof entry === 'object' && Array.isArray(entry.tools) ? entry.tools : []
        for (const tool of tools) {
          if (tool === null || typeof tool !== 'object') continue
          const meta = tool.subagent
          if (meta === null || typeof meta !== 'object') continue
          const count = Number.isInteger(meta.count) && meta.count > 0
            ? Math.min(meta.count, 64)
            : 1
          const status = typeof tool.status === 'string' ? tool.status.trim().toLowerCase() : ''
          const startedAt = Number.isFinite(tool.startedAt) ? tool.startedAt : null
          const updatedAt = Number.isFinite(tool.updatedAt) ? tool.updatedAt : null
          const running = status === 'in_progress' || status === 'pending' || status === 'running'
          const failed = status === 'failed' || status === 'error' || status === 'cancelled'
          const idleMs = updatedAt === null ? null : Math.max(0, now - updatedAt)
          const state = failed
            ? 'failed'
            : running && idleMs !== null && idleMs >= SUBAGENT_STUCK_MS
              ? 'stuck'
              : running && entry.streaming !== true
                ? 'unconfirmed'
                : running
                  ? 'running'
                  : status === 'completed'
                    ? 'dispatched'
                    : 'unknown'
          rows.push({
            toolCallId: typeof tool.toolCallId === 'string' ? tool.toolCallId : '',
            sessionId: typeof tool.subagentSessionId === 'string' ? tool.subagentSessionId : '',
            title: typeof tool.title === 'string' ? tool.title : '',
            role: typeof meta.role === 'string' ? meta.role : '',
            prompt: typeof meta.prompt === 'string' ? meta.prompt : '',
            count,
            state,
            startedAt,
            idleMs,
          })
        }
      }
      return rows
    }

    /**
     * Read the child sessions the agent announced through ACP v1 subagents.
     *
     * The state is the agent's own work-state snapshot, not an inference: an
     * `idle` snapshot is not a success claim, so a reported `stopReason` only
     * sharpens the label. A cleared or never reported state stays unconfirmed.
     * @param {unknown} subagents - `snapshot.subagents` from the Host.
     * @returns {Array<object>} bounded rows, announcement order.
     */
    function collectProtocolSubagentRows(subagents) {
      const items = subagents !== null && typeof subagents === 'object' && Array.isArray(subagents.items)
        ? subagents.items
        : []
      const rows = []
      for (const item of items.slice(0, 16)) {
        if (item === null || typeof item !== 'object') continue
        const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
        if (sessionId === '') continue
        const rawState = typeof item.state === 'string' ? item.state : ''
        const stopReason = typeof item.stopReason === 'string' ? item.stopReason : ''
        let state
        if (item.cancelRequested === true) state = 'cancelling'
        else if (rawState === 'running') state = 'running'
        else if (rawState === 'requires_action') state = 'requires_action'
        else if (rawState === 'unknown') state = 'unknown'
        else if (rawState === 'idle') {
          state = stopReason === 'cancelled' ? 'cancelled' : stopReason === 'error' ? 'failed' : 'idle'
        } else if (rawState !== '') state = 'unknown'
        else state = 'unconfirmed'
        const settled = state === 'idle' || state === 'cancelled' || state === 'failed'
        rows.push({
          source: 'protocol',
          sessionId,
          parentSessionId: typeof item.parentSessionId === 'string' ? item.parentSessionId : '',
          title: typeof item.title === 'string' ? item.title : '',
          description: typeof item.description === 'string' ? item.description : '',
          state,
          stopReason,
          canCancel: item.canCancel === true && !settled,
          cancelRequested: item.cancelRequested === true,
          toolCalls: Number.isInteger(item.toolCalls) ? item.toolCalls : 0,
          activity: typeof item.activity === 'string' ? item.activity : '',
          updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : null,
          count: 1,
          prompt: '',
          toolCallId: '',
        })
      }
      return rows
    }

    /**
     * Merge agent-reported children with the launch ledger inferred from tools.
     *
     * A protocol row wins for the same session; a launch call that links to it
     * through a `session` reference only adds its prompt preview and count, so
     * one child is never listed twice. Unlinked launches remain as the
     * degraded view for agents that do not expose subagents.
     * @param {Array<object>} transcript - live or stored transcript entries.
     * @param {unknown} subagents - `snapshot.subagents` from the Host.
     * @param {number} now - render instant in epoch milliseconds.
     * @returns {Array<object>} merged bounded rows.
     */
    function mergeSubagentRows(transcript, subagents, now) {
      const protocol = collectProtocolSubagentRows(subagents)
      const bySession = new Map(protocol.map(row => [row.sessionId, row]))
      const extras = []
      for (const row of collectSubagentRows(transcript, now)) {
        const linked = row.sessionId !== '' ? bySession.get(row.sessionId) : undefined
        if (linked === undefined) {
          extras.push(row)
          continue
        }
        if (row.prompt !== '') linked.prompt = row.prompt
        linked.count = Math.max(linked.count, row.count)
        linked.toolCallId = row.toolCallId
      }
      return [...protocol, ...extras]
    }

    /**
     * CPU percent between two cumulative CPU-second samples.
     *
     * A percentage needs a wall-clock delta and two monotonic samples; a first
     * poll, a zero interval, a missing value or a restarted process yields the
     * dash instead of a fabricated number.
     * @param {unknown} current - latest cumulative CPU seconds.
     * @param {unknown} previous - earlier cumulative CPU seconds.
     * @param {unknown} elapsedMs - wall-clock milliseconds between them.
     * @returns {string} "12.3%", or an em dash when no sample pair exists.
     */
    function formatCpuPercent(current, previous, elapsedMs) {
      if (typeof current !== 'number' || !Number.isFinite(current)) return '—'
      if (typeof previous !== 'number' || !Number.isFinite(previous)) return '—'
      if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return '—'
      if (current < previous) return '—'
      return `${(((current - previous) / (elapsedMs / 1000)) * 100).toFixed(1)}%`
    }

    /**
     * Compact token count: 999, 1k, 12.3k, 1.2M.
     * @param {unknown} value - token count.
     * @returns {string} compact text, or the dash when unusable.
     */
    function formatTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
      const trimmed = input => input.toFixed(1).replace(/\.0$/, '')
      if (value >= 1000000) return `${trimmed(value / 1000000)}M`
      if (value >= 1000) return `${trimmed(value / 1000)}k`
      return String(Math.round(value))
    }

    /**
     * Exact integer token count with three-digit grouping.
     * @param {unknown} value - token count.
     * @returns {string} grouped count, or the dash when unusable.
     */
    function formatExactTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
      const digits = String(Math.trunc(value))
      const groups = []
      for (let end = digits.length; end > 0; end -= 3) {
        groups.unshift(digits.slice(Math.max(0, end - 3), end))
      }
      return groups.join(',')
    }

    /**
     * Compact duration: 45.2s under a minute, 2m42s from there on.
     * @param {unknown} ms - duration in milliseconds.
     * @returns {string | null} compact duration text, or null when absent.
     */
    function formatCompactDuration(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
      const s = ms / 1000
      if (s < 60) return `${Math.round(s * 10) / 10}s`
      const whole = Math.round(s)
      return `${Math.floor(whole / 60)}m${whole % 60}s`
    }

    function roundedCacheUnits(cacheReadTokens, denominator) {
      const doubledScale = 200
      const denominatorQuotient = Math.floor(denominator / doubledScale)
      const denominatorRemainder = denominator % doubledScale
      let lower = 0
      let upper = 100
      while (lower < upper) {
        const candidate = Math.floor((lower + upper + 1) / 2)
        const factor = candidate * 2 - 1
        const threshold = factor * denominatorQuotient
          + Math.ceil((factor * denominatorRemainder) / doubledScale)
        if (cacheReadTokens >= threshold) lower = candidate
        else upper = candidate - 1
      }
      return lower
    }

    /**
     * Cache-hit share of prompt-side input without rounding a partial hit to 100%.
     * @param {unknown} cacheReadTokens - prompt tokens served from cache.
     * @param {unknown} promptTokens - aggregate prompt tokens.
     * @returns {string | null} percentage text, or null when unavailable.
     */
    function formatCacheHitPercent(cacheReadTokens, promptTokens) {
      if (typeof cacheReadTokens !== 'number' || !Number.isFinite(cacheReadTokens) || cacheReadTokens < 0) return null
      if (typeof promptTokens !== 'number' || !Number.isFinite(promptTokens) || promptTokens <= 0) return null
      const read = Math.trunc(cacheReadTokens)
      const prompt = Math.trunc(promptTokens)
      if (read > prompt) return null
      const missed = prompt - read
      if (missed === 0) return '100'
      const rounded = roundedCacheUnits(read, prompt)
      if (rounded < 100) return String(rounded)
      let distinguishingPlaces = 1
      let scaledDoubleGap = missed * 200
      const denominatorTens = Math.floor(prompt / 10)
      while (scaledDoubleGap <= denominatorTens) {
        scaledDoubleGap *= 10
        distinguishingPlaces += 1
      }
      const denominatorOnes = prompt % 10
      let roundedLoss = 5
      for (let loss = 1; loss < 5; loss += 1) {
        const factor = loss * 2 + 1
        const threshold = factor * denominatorTens + Math.floor((factor * denominatorOnes) / 10)
        if (scaledDoubleGap <= threshold) {
          roundedLoss = loss
          break
        }
      }
      return `99.${'9'.repeat(distinguishingPlaces - 1)}${10 - roundedLoss}`
    }

    function nonNegIntOrNull(value) {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null
    }

    /**
     * Validate and compute display metrics for a session token-usage summary.
     * @param {unknown} raw - normalized host `tokenUsage` object.
     * @returns {{totalTokens: number, inputTokens: number, uncachedInputTokens: number, outputTokens: number, thoughtTokens: number | null, cachedReadTokens: number | null, cachedWriteTokens: number | null, cacheHitPercent: string | null} | null} display summary.
     */
    function normalizeSessionTokenUsage(raw) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
      const totalTokens = nonNegIntOrNull(raw.totalTokens)
      const inputTokens = nonNegIntOrNull(raw.inputTokens)
      const outputTokens = nonNegIntOrNull(raw.outputTokens)
      if (totalTokens === null || inputTokens === null || outputTokens === null) return null
      const uncachedInputTokens = nonNegIntOrNull(raw.uncachedInputTokens) ?? inputTokens
      const thoughtTokens = nonNegIntOrNull(raw.thoughtTokens)
      const cachedReadTokens = nonNegIntOrNull(raw.cachedReadTokens)
      const cachedWriteTokens = nonNegIntOrNull(raw.cachedWriteTokens)
      if (totalTokens === 0 && inputTokens === 0 && outputTokens === 0) return null
      const promptTokens = uncachedInputTokens + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0)
      const cacheHitPercent = cachedReadTokens === null
        ? null
        : formatCacheHitPercent(cachedReadTokens, promptTokens)
      return {
        totalTokens,
        inputTokens,
        uncachedInputTokens,
        outputTokens,
        thoughtTokens,
        cachedReadTokens,
        cachedWriteTokens,
        cacheHitPercent,
      }
    }

    /**
     * Derive session activity & token usage from a read-only transcript array.
     * @param {unknown} transcript - transcript entries.
     * @returns {{sessionStats: {turns: number, toolCalls: number, durationMs: number}, tokenUsage: ReturnType<typeof normalizeSessionTokenUsage>}} derived stats.
     */
    function deriveTranscriptStats(transcript) {
      let turns = 0
      let toolCalls = 0
      let durationMs = 0
      let totalTokens = 0
      let inputTokens = 0
      let uncachedInputTokens = 0
      let outputTokens = 0
      let thoughtTokens = null
      let cachedReadTokens = null
      let cachedWriteTokens = null
      let hasUsage = false
      if (Array.isArray(transcript)) {
        for (const entry of transcript) {
          if (entry?.kind !== 'agent' || entry.streaming === true) continue
          turns += 1
          if (Array.isArray(entry.tools)) toolCalls += entry.tools.length
          if (typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && entry.durationMs > 0) {
            durationMs += Math.trunc(entry.durationMs)
          }
          const u = normalizeSessionTokenUsage(entry.usage)
          if (u !== null) {
            hasUsage = true
            totalTokens += u.totalTokens
            inputTokens += u.inputTokens
            uncachedInputTokens += u.uncachedInputTokens
            outputTokens += u.outputTokens
            if (u.thoughtTokens !== null) thoughtTokens = (thoughtTokens ?? 0) + u.thoughtTokens
            if (u.cachedReadTokens !== null) cachedReadTokens = (cachedReadTokens ?? 0) + u.cachedReadTokens
            if (u.cachedWriteTokens !== null) cachedWriteTokens = (cachedWriteTokens ?? 0) + u.cachedWriteTokens
          }
        }
      }
      return {
        sessionStats: { turns, toolCalls, durationMs },
        tokenUsage: hasUsage
          ? normalizeSessionTokenUsage({
            totalTokens,
            inputTokens,
            uncachedInputTokens,
            outputTokens,
            thoughtTokens,
            cachedReadTokens,
            cachedWriteTokens,
          })
          : null,
      }
    }

    /**
     * Context usage line: "12.3k / 200k (6%)".
     *
     * Both numbers come from the snapshot's ACP usage update; a missing or
     * unusable pair stays a dash. No percentage is invented without a size.
     * @param {{used?: unknown, size?: unknown} | null} usage - snapshot usage.
     * @returns {string} display text, or the dash.
     */
    function formatContextUsage(usage) {
      if (typeof usage !== 'object' || usage === null) return '—'
      const used = usage.used
      const size = usage.size
      if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return '—'
      if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return '—'
      return `${formatTokens(used)} / ${formatTokens(size)} (${Math.round((used / size) * 100)}%)`
    }

    /**
     * Format optional `usage.cost` returned by the agent.
     * @param {{amount?: unknown, currency?: unknown} | null | undefined} cost - optional cost object.
     * @returns {string | null} formatted cost, or null when absent/invalid.
     */
    function formatUsageCost(cost) {
      if (typeof cost !== 'object' || cost === null || Array.isArray(cost)) return null
      const amount = cost.amount
      const currency = typeof cost.currency === 'string' ? cost.currency.trim() : ''
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || currency === '') return null
      const text = amount === 0 ? '0' : amount.toFixed(amount < 0.1 ? 4 : 2).replace(/\.?0+$/, '')
      return currency.toUpperCase() === 'USD' ? `$${text}` : `${text} ${currency}`
    }

    /**
     * Format a message timestamp as HH:MM without inventing a date.
     * @param {unknown} at - epoch milliseconds.
     * @returns {{iso: string, text: string} | null} formatted timestamp, or null when missing.
     */
    function formatEntryTime(at) {
      if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null
      const date = new Date(at)
      if (Number.isNaN(date.getTime())) return null
      const iso = date.toISOString()
      try {
        return { iso, text: new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(date) }
      } catch {
        return { iso, text: date.toTimeString().slice(0, 5) }
      }
    }

    /**
     * Map an ACP tool-call status string to a display tone bucket.
     * @param {unknown} status - raw status reported by the agent.
     * @returns {'running' | 'done' | 'error' | 'neutral'} tone bucket.
     */
    function toolStatusTone(status) {
      if (typeof status !== 'string') return 'neutral'
      const normalized = status.trim().toLowerCase()
      if (normalized === 'in_progress' || normalized === 'pending' || normalized === 'running') return 'running'
      if (normalized === 'completed' || normalized === 'done' || normalized === 'success') return 'done'
      if (normalized === 'failed' || normalized === 'error' || normalized === 'cancelled') return 'error'
      return 'neutral'
    }

    const TOOL_KIND_MARKS = new Map([
      ['read', '≡'], ['edit', '✎'], ['delete', '−'], ['move', '↗'], ['search', '⌕'],
      ['execute', '›'], ['think', '…'], ['fetch', '↓'], ['switch_mode', '⇄'], ['other', '·'],
    ])
    const TOOL_STATUS_LABELS = new Map([
      ['pending', 'pending'], ['in_progress', 'in_progress'], ['running', 'in_progress'],
      ['completed', 'completed'], ['done', 'completed'], ['success', 'completed'],
      ['failed', 'failed'], ['error', 'failed'], ['cancelled', 'cancelled'],
    ])
    const TOOL_STATUS_MARKS = { pending: '○', in_progress: '◌', completed: '✓', failed: '!', cancelled: '×' }
    const ACP_STOP_LABELS = new Map([
      ['max_tokens', 'stopReason.maxTokens'], ['max_turn_requests', 'stopReason.maxTurnRequests'],
      ['refusal', 'stopReason.refusal'], ['cancelled', 'stopReason.cancelled'],
    ])

    function toolDiffTarget(toolCallId, index) {
      return JSON.stringify([toolCallId, index])
    }

    function indexToolDiffs(tools) {
      const files = new Map()
      for (const tool of tools) {
        if (!Array.isArray(tool.diffs)) continue
        tool.diffs.forEach((diff, index) => {
          if (typeof diff?.path !== 'string' || diff.path === '') return
          if (!files.has(diff.path)) files.set(diff.path, [])
          files.get(diff.path).push(toolDiffTarget(tool.toolCallId, index))
        })
      }
      return files
    }

    // #region diff-lines
    // A reported diff is display-only, so its alignment is pure and bounded:
    // crop identical edges, align a small changed middle, fold long unchanged
    // runs. No diff may make one render quadratic in the document length, and
    // a bounded fallback must stay cheap instead of guessing an order.
    const MAX_DIFF_LINES = 8192
    const MAX_LCS_CELLS = 40_000
    const MAX_DIFF_ROWS = 400
    const DIFF_FOLD_THRESHOLD = 6
    const DIFF_FOLD_CONTEXT = 3

    /**
     * Split one side of a reported diff into display lines.
     *
     * One trailing newline is not a line of its own, so an empty file and a
     * file that merely ends with a newline do not gain a blank row. CRLF is
     * shown as LF because the diff is display-only.
     * @param {string} text - one side of a diff.
     * @returns {string[]} lines.
     */
    function splitDiffLines(text) {
      if (text === '') return []
      const lines = text.split('\n')
      if (lines.at(-1) === '') lines.pop()
      return lines.map(line => (line.endsWith('\r') ? line.slice(0, -1) : line))
    }

    /**
     * Crop the identical leading and trailing lines from two sides.
     *
     * An edit in a large file shares most lines, so cropping first keeps the
     * bounded LCS table on the changed middle only.
     * @param {string[]} oldLines - previous side.
     * @param {string[]} newLines - next side.
     * @returns {{prefix: string[], oldMiddle: string[], newMiddle: string[], suffix: string[]}} cropped sides.
     */
    function cropDiffLines(oldLines, newLines) {
      const shortest = Math.min(oldLines.length, newLines.length)
      let start = 0
      while (start < shortest && oldLines[start] === newLines[start]) start += 1
      let oldEnd = oldLines.length
      let newEnd = newLines.length
      while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
        oldEnd -= 1
        newEnd -= 1
      }
      return {
        prefix: oldLines.slice(0, start),
        oldMiddle: oldLines.slice(start, oldEnd),
        newMiddle: newLines.slice(start, newEnd),
        suffix: oldLines.slice(oldEnd),
      }
    }

    /**
     * Align two bounded changed middles with a longest-common-subsequence table.
     *
     * The table is a `Uint32Array` and capped by MAX_LCS_CELLS; when the cap is
     * exceeded the answer is null instead of a guessed alignment. A tie keeps
     * the deletion first, so a replaced line reads as `-` then `+`.
     * @param {string[]} oldLines - removed side.
     * @param {string[]} newLines - added side.
     * @returns {Array<{kind: 'same'|'add'|'del', text: string}> | null} aligned rows, or null when too large.
     */
    function alignDiffLines(oldLines, newLines) {
      if (oldLines.length === 0) return newLines.map(text => ({ kind: 'add', text }))
      if (newLines.length === 0) return oldLines.map(text => ({ kind: 'del', text }))
      if (oldLines.length * newLines.length > MAX_LCS_CELLS) return null
      const width = newLines.length + 1
      const table = new Uint32Array((oldLines.length + 1) * width)
      for (let i = oldLines.length - 1; i >= 0; i -= 1) {
        for (let j = newLines.length - 1; j >= 0; j -= 1) {
          table[i * width + j] = oldLines[i] === newLines[j]
            ? table[(i + 1) * width + j + 1] + 1
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
        }
      }
      const rows = []
      let i = 0
      let j = 0
      while (i < oldLines.length && j < newLines.length) {
        if (oldLines[i] === newLines[j]) {
          rows.push({ kind: 'same', text: oldLines[i] })
          i += 1
          j += 1
        } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
          rows.push({ kind: 'del', text: oldLines[i] })
          i += 1
        } else {
          rows.push({ kind: 'add', text: newLines[j] })
          j += 1
        }
      }
      for (; i < oldLines.length; i += 1) rows.push({ kind: 'del', text: oldLines[i] })
      for (; j < newLines.length; j += 1) rows.push({ kind: 'add', text: newLines[j] })
      return rows
    }

    /**
     * Number aligned rows on both sides.
     *
     * An unchanged row exists in both files, an addition only in the new one
     * and a deletion only in the old one, so a fold marker can name the exact
     * source range it hides.
     * @param {Array<{kind: string, text?: string}>} rows - aligned rows.
     * @returns {Array<{kind: string, text?: string, oldLine: number|null, newLine: number|null}>} numbered rows.
     */
    function numberDiffRows(rows) {
      let oldLine = 0
      let newLine = 0
      return rows.map(row => {
        if (row.kind === 'same') {
          oldLine += 1
          newLine += 1
          return { ...row, oldLine, newLine }
        }
        if (row.kind === 'add') {
          newLine += 1
          return { ...row, oldLine: null, newLine }
        }
        oldLine += 1
        return { ...row, oldLine, newLine: null }
      })
    }

    /**
     * Fold unchanged runs longer than six lines, keeping three context lines
     * at each end.
     *
     * The hidden rows and their source range stay on the marker, so expanding
     * it shows the exact text later; none of that text enters the DOM until
     * the reader asks for it.
     * @param {Array<{kind: string, text?: string, oldLine?: number|null, newLine?: number|null}>} rows - numbered rows.
     * @returns {Array<object>} display rows with fold markers.
     */
    function foldDiffRows(rows) {
      const folded = []
      let index = 0
      while (index < rows.length) {
        if (rows[index].kind !== 'same') {
          folded.push(rows[index])
          index += 1
          continue
        }
        let end = index
        while (end < rows.length && rows[end].kind === 'same') end += 1
        if (end - index <= DIFF_FOLD_THRESHOLD) {
          for (let at = index; at < end; at += 1) folded.push(rows[at])
        } else {
          const head = index + DIFF_FOLD_CONTEXT
          const tail = end - DIFF_FOLD_CONTEXT
          for (let at = index; at < head; at += 1) folded.push(rows[at])
          const hidden = rows.slice(head, tail)
          folded.push({
            kind: 'fold',
            count: hidden.length,
            oldStart: hidden[0].oldLine,
            oldEnd: hidden.at(-1).oldLine,
            newStart: hidden[0].newLine,
            newEnd: hidden.at(-1).newLine,
            hidden,
          })
          for (let at = tail; at < end; at += 1) folded.push(rows[at])
        }
        index = end
      }
      return folded
    }

    /**
     * Render one reported diff as display rows instead of two full panes.
     *
     * `oldText === null` is a created file, so every line is an addition. A
     * side that exceeds MAX_DIFF_LINES, a changed middle that exceeds
     * MAX_LCS_CELLS, or an alignment that exceeds MAX_DIFF_ROWS returns null:
     * the caller falls back to the two bounded panes instead of a guessed
     * order.
     * @param {string | null} oldText - previous side, or null for a created file.
     * @param {string} newText - next side.
     * @returns {{rows: Array<object>, added: number, removed: number, exact: boolean} | null} display diff, or null to fall back.
     */
    function computeLineDiff(oldText, newText) {
      if (typeof newText !== 'string') return null
      const newLines = splitDiffLines(newText)
      if (newLines.length > MAX_DIFF_LINES) return null
      if (oldText === null) {
        if (newLines.length > MAX_DIFF_ROWS) return null
        return {
          rows: numberDiffRows(newLines.map(text => ({ kind: 'add', text }))),
          added: newLines.length,
          removed: 0,
          exact: true,
        }
      }
      if (typeof oldText !== 'string') return null
      const oldLines = splitDiffLines(oldText)
      if (oldLines.length > MAX_DIFF_LINES) return null
      const cropped = cropDiffLines(oldLines, newLines)
      const middle = alignDiffLines(cropped.oldMiddle, cropped.newMiddle)
      if (middle === null || middle.length > MAX_DIFF_ROWS) return null
      const rows = numberDiffRows([
        ...cropped.prefix.map(text => ({ kind: 'same', text })),
        ...middle,
        ...cropped.suffix.map(text => ({ kind: 'same', text })),
      ])
      return {
        rows: foldDiffRows(rows),
        added: middle.filter(row => row.kind === 'add').length,
        removed: middle.filter(row => row.kind === 'del').length,
        exact: true,
      }
    }

    // One cache per rendered diff object: a file index and the diff card ask
    // for the same alignment in one render, and a Host update replaces the
    // diff object instead of mutating it, so entries never go stale.
    const TOOL_LINE_DIFFS = new WeakMap()

    /**
     * Cached display alignment for one reported diff.
     *
     * A truncated preview still describes a real edit, so its rows remain
     * renderable, but `exact` turns false: the counts cover only the preview
     * and no card may present them as the whole change. A null result means
     * the two panes are the only honest fallback.
     * @param {unknown} diff - one reported `{path, oldText, newText, truncated}` diff.
     * @returns {{rows: Array<object>, added: number, removed: number, exact: boolean} | null} shared display diff.
     */
    function getToolLineDiff(diff) {
      if (diff === null || typeof diff !== 'object') return null
      if (TOOL_LINE_DIFFS.has(diff)) return TOOL_LINE_DIFFS.get(diff)
      let result = null
      if (typeof diff.newText === 'string') {
        const oldText = diff.oldText === undefined ? null : diff.oldText
        result = computeLineDiff(oldText, diff.newText)
        if (result !== null && diff.truncated === true) result = { ...result, exact: false }
      }
      TOOL_LINE_DIFFS.set(diff, result)
      return result
    }
    // #endregion diff-lines

    /**
     * Normalized ratio, percent, pressure tone and optional cost for a context usage snapshot.
     * @param {{used?: unknown, size?: unknown, cost?: unknown} | null} usage - snapshot usage.
     * @returns {{ratio: number, percent: number, tone: 'normal' | 'warn' | 'danger', label: string, cost: string | null} | null} metrics.
     */
    function contextMetrics(usage) {
      if (typeof usage !== 'object' || usage === null) return null
      const used = usage.used
      const size = usage.size
      if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null
      if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return null
      const ratio = Math.max(0, Math.min(1, used / size))
      const percent = Math.round((used / size) * 100)
      const tone = percent >= 90 ? 'danger' : percent >= 75 ? 'warn' : 'normal'
      return {
        ratio,
        percent,
        tone,
        label: `${formatTokens(used)} / ${formatTokens(size)} (${percent}%)`,
        cost: formatUsageCost(usage.cost),
      }
    }

    /**
     * Percent text for a quota window.
     * @param {unknown} percent - remaining percent.
     * @returns {string} rounded "42%", or the dash.
     */
    function formatUsagePercent(percent) {
      if (typeof percent !== 'number' || !Number.isFinite(percent)) return '—'
      return `${Math.round(percent)}%`
    }

    /**
     * Tone bucket for a remaining percentage.
     * @param {unknown} percent - remaining percent.
     * @returns {'normal' | 'warn' | 'danger' | 'unknown'} theme bucket.
     */
    function usageTone(percent) {
      if (typeof percent !== 'number' || !Number.isFinite(percent)) return 'unknown'
      if (percent < 10) return 'danger'
      if (percent < 30) return 'warn'
      return 'normal'
    }

    // #region usage-cache
    /** Once a window rolls over, its saved percentage is not a current reading. */
    function quotaWindowDisplay(window, now) {
      const resetAt = epochMs(window?.resetsAt)
      const expired = resetAt !== null && resetAt <= now
      return { percent: expired ? null : (window?.remainingPercent ?? null), expired }
    }

    /**
     * Normalize GET /usage into display-safe groups.
     * @param {unknown} value - HTTP value from `/usage`.
     * @returns {{groups: Array<object>, fetchedAt: unknown, stale: boolean} | null} usable quota, or null.
     */
    function normalizeUsage(value) {
      if (typeof value !== 'object' || value === null) return null
      if (!Array.isArray(value.groups)) return null
      const windowOrNull = raw => {
        if (typeof raw !== 'object' || raw === null) return null
        const percent = typeof raw.remainingPercent === 'number' && Number.isFinite(raw.remainingPercent)
          ? raw.remainingPercent
          : null
        const resetsAt = typeof raw.resetsAt === 'string' && raw.resetsAt.trim() !== '' ? raw.resetsAt : null
        if (percent === null && resetsAt === null) return null
        return { remainingPercent: percent, resetsAt }
      }
      const groups = []
      for (const entry of value.groups) {
        if (typeof entry !== 'object' || entry === null) continue
        groups.push({
          name: typeof entry.name === 'string' ? entry.name : '',
          weekly: windowOrNull(entry.weekly),
          fiveHour: windowOrNull(entry.fiveHour),
        })
      }
      return {
        groups,
        fetchedAt: value.fetchedAt === undefined ? null : value.fetchedAt,
        stale: value.stale === true,
      }
    }

    /** Per-tab storage key for the last successful plan-quota snapshot. */
    const USAGE_STORAGE_KEY = 'dsh-agchat-usage-cache'

    /**
     * Validate a quota snapshot restored from sessionStorage.
     *
     * The record is a previous page's successful read; it never becomes a fresh
     * read by itself. A malformed record is dropped so a corrupt cache cannot
     * break the first render.
     * @param {unknown} raw - parsed JSON candidate.
     * @returns {{data: object, savedAt: number} | null} restored snapshot, or null.
     */
    function sanitizePersistedUsage(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      const data = normalizeUsage(raw.data)
      if (data === null || data.groups.length === 0) return null
      const savedAt = typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt) && raw.savedAt > 0
        ? raw.savedAt
        : 0
      return { data, savedAt }
    }

    /**
     * Read the last successful quota snapshot for this tab.
     *
     * Restoring is a view seed only: the panel stays on these numbers until the
     * user presses Refresh, exactly like a panel reopened without a reload.
     * @param {Storage | null} storage - session storage.
     * @returns {{status: string, data: object, stale: boolean, error: null, restored: true, savedAt: number} | null} view seed.
     */
    function readPersistedUsage(storage) {
      if (storage === null) return null
      try {
        const raw = storage.getItem(USAGE_STORAGE_KEY)
        if (typeof raw !== 'string' || raw === '') return null
        const restored = sanitizePersistedUsage(JSON.parse(raw))
        if (restored === null) return null
        return {
          status: 'ready',
          data: { ...restored.data, stale: true },
          stale: true,
          error: null,
          restored: true,
          savedAt: restored.savedAt,
        }
      } catch {
        return null
      }
    }

    /**
     * Persist the last successful quota snapshot so a reload reopens on the
     * same numbers instead of querying again.
     * @param {Storage | null} storage - session storage.
     * @param {object} data - normalized quota snapshot.
     * @returns {void}
     */
    function writePersistedUsage(storage, data) {
      if (storage === null) return
      try {
        storage.setItem(USAGE_STORAGE_KEY, JSON.stringify({ data, savedAt: Date.now() }))
      } catch {
        // Best-effort: an unwritable cache only costs one manual refresh.
      }
    }
    // #endregion usage-cache

    /**
     * Short display form of a session id.
     * @param {unknown} id - session id.
     * @returns {string} eight characters plus an ellipsis, or the dash.
     */
    function shortSessionId(id) {
      if (typeof id !== 'string' || id.trim() === '') return '—'
      const text = id.trim()
      return text.length > 8 ? `${text.slice(0, 8)}…` : text
    }

    /**
     * Render a scalar without inventing a value.
     * @param {unknown} value - scalar from the diagnostics reply.
     * @returns {string} text, or an em dash for null/non-finite input.
     */
    function dashValue(value) {
      if (value === null || value === undefined) return '—'
      if (typeof value === 'string') return value.trim() === '' ? '—' : value
      if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '—'
      if (typeof value === 'boolean') return value ? 'true' : 'false'
      return '—'
    }

    /**
     * Epoch milliseconds from a number or an ISO string.
     * @param {unknown} value - timestamp.
     * @returns {number | null} usable epoch milliseconds.
     */
    function epochMs(value) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Date.parse(value)
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null
      }
      return null
    }

    /**
     * Normalize `cliUpdate` status from `/diagnostics` or `/cli-update/*`.
     * @param {unknown} value - raw CLI update object.
     * @returns {object} normalized update view.
     */
    function normalizeCliUpdate(value) {
      const input = typeof value === 'object' && value !== null ? value : {}
      const stringOrNull = item => typeof item === 'string' && item.trim() !== '' ? item : null
      const error = typeof input.error === 'object' && input.error !== null && typeof input.error.code === 'string'
        ? { code: input.error.code, message: typeof input.error.message === 'string' ? input.error.message : '' }
        : null
      return {
        supported: input.supported === true,
        checking: input.checking === true,
        installing: input.installing === true,
        checkedAt: epochMs(input.checkedAt),
        installedVersion: stringOrNull(input.installedVersion),
        latestVersion: stringOrNull(input.latestVersion),
        updateAvailable: typeof input.updateAvailable === 'boolean' ? input.updateAvailable : null,
        updatedAt: epochMs(input.updatedAt),
        updatedToVersion: stringOrNull(input.updatedToVersion),
        error,
      }
    }

    /**
     * Normalize `GET /diagnostics` into display-safe fields.
     *
     * Missing or malformed fields become null so the panel shows the dash; no
     * number or status is invented.
     * @param {unknown} value - HTTP value from the diagnostics route.
     * @returns {object | null} normalized view, or null when not an object.
     */
    function normalizeDiagnostics(value) {
      if (typeof value !== 'object' || value === null) return null
      const session = typeof value.session === 'object' && value.session !== null ? value.session : {}
      const turn = typeof session.turn === 'object' && session.turn !== null ? session.turn : {}
      const child = typeof value.child === 'object' && value.child !== null ? value.child : {}
      const agy = typeof value.agy === 'object' && value.agy !== null ? value.agy : {}
      const cli = typeof value.cli === 'object' && value.cli !== null ? value.cli : {}
      const nonNegative = input => typeof input === 'number' && Number.isFinite(input) && input >= 0 ? input : null
      const stringOrNull = input => typeof input === 'string' && input.trim() !== '' ? input : null
      return {
        supported: value.supported === true,
        session: {
          phase: stringOrNull(session.phase),
          sessionId: stringOrNull(session.sessionId),
          directory: stringOrNull(session.directory),
          turn: {
            active: turn.active === true,
            startedAt: epochMs(turn.startedAt),
          },
        },
        child: {
          alive: child.alive === true,
          pid: nonNegative(child.pid),
          uptimeMs: nonNegative(child.uptimeMs),
          rssBytes: nonNegative(child.rssBytes),
          cpuSeconds: nonNegative(child.cpuSeconds),
        },
        agy: {
          processCount: nonNegative(agy.processCount),
          totalRssBytes: nonNegative(agy.totalRssBytes),
          foreignCount: nonNegative(agy.foreignCount),
        },
        cli: {
          path: stringOrNull(cli.path),
          installedAt: epochMs(cli.installedAt),
          installedVersion: stringOrNull(cli.installedVersion),
          runningVersion: stringOrNull(cli.runningVersion),
        },
        cliUpdate: normalizeCliUpdate(value.cliUpdate),
      }
    }
    // #endregion diagnostics-format

    const EN = {
      panel: 'Antigravity',
      'composer.label': 'Message',
      'composer.context': 'Context {value}',
      'status.idle': 'Not connected',
      'status.suspended': 'Suspended',
      'status.loading': 'Checking…',
      'status.stale': 'Reconnecting…',
      'status.connecting': 'Connecting…',
      'status.ready': 'Ready',
      'status.working': 'Answering…',
      'status.error': 'Error',
      'sync.paused': 'Sync paused · Refresh',
      'sync.resume': 'Resume sync and refresh status',
      'mode.offline': 'Offline stand-in',
      'mode.real': 'Real connection',
      'meta.protocol': 'ACP v{version}',
      'action.connect': 'Start session',
      'action.resumeIdle': 'Resume now',
      'action.disconnect': 'End session',
      'action.cancel': 'Cancel turn',
      'action.send': 'Send',
      'action.attach': 'Add attachment',
      'action.remove': 'Remove {name}',
      'action.close': 'Back to conversation',
      'action.dismiss': 'Dismiss',
      'empty.loading': 'Loading…',
      'empty.connecting': 'Starting session…',
      'empty.greeting': 'How can I help?',
      'placeholder.ready': 'Describe what you want to build; / for commands',
      'placeholder.idleResumable': 'Type to resume the session…',
      'idle.badge': 'Suspended',
      'idle.banner': 'Session suspended after inactivity — send a message or resume to continue',
      'placeholder.loading': 'Waiting for the chat service…',
      'placeholder.unavailable': 'The chat service is not reachable.',
      'placeholder.working': 'Draft your next message…',
      'draft.waiting': 'Enter queues it to send after this turn',
      'queue.queued': 'Queued · sends after this turn',
      'queue.sending': 'Sending queued message…',
      'queue.held': 'Not sent · {reason}',
      'queue.action': 'Queue for after this turn',
      'queue.send': 'Send',
      'queue.undo': 'Undo',
      'queue.edit': 'Edit queued message',
      'queue.editAction': 'Edit',
      'queue.save': 'Save',
      'queue.cancelEdit': 'Cancel',
      'queue.editing': 'Editing · sends after this turn',
      'queue.full': 'A message is already queued. Wait for it to send, or edit it in place.',
      'queue.heldFull': 'A message is waiting unsent. Edit it, send it now, or take it back.',
      'queue.wait': 'Available when the current turn is steady.',
      'queue.wait.sending': 'Waiting for the current request to finish.',
      'queue.wait.stale': 'Waiting for the connection to recover.',
      'queue.wait.cancelling': 'The turn is being cancelled.',
      'queue.wait.limit': 'Too many attachments for one message (max {max}).',
      'queue.attachmentsOnly': 'Attachments only',
      'queue.reason.cancelled': 'the turn was cancelled',
      'queue.reason.error': 'the turn failed',
      'queue.reason.disconnected': 'the session ended',
      'queue.reason.session': 'the session or workspace changed',
      'queue.reason.turn': 'the turn did not finish normally',
      'queue.reason.history': 'the conversation history was opened',
      'queue.reason.possibly-sent': 'the connection failed; it may have been sent — check the conversation before resending',
      'queue.reason.busy': 'another reply is already running',
      'queue.reason.send-limit': 'this connection reached its accepted-message limit; resume or reconnect to continue',
      'queue.reason.generic': 'it was not sent automatically',
      'queue.undoOverflow': 'Restored more than {max} attachments. Remove some before sending.',
      'drop.hint': 'Drop files to attach',
      'permission.title': 'Permission requested',
      'permission.body': 'The agent asks before running: {title}',
      'permission.kind': 'Operation: {kind}',
      'permission.target': 'Target not reported',
      'permission.diffCount': 'Change previews shown: {count}',
      'permission.diffPosition': 'Preview {index}/{count}',
      'permission.diffIncomplete': 'Some changes are omitted or truncated.',
      'permission.diffWholeOperation': 'Your choice applies to the entire operation.',
      'permission.receipt': 'Permission · {choice} · {title}',
      'permission.receipt.cancelled': 'Request cancelled',
      'permission.receipt.user-declined': 'Declined and cancelled turn',
      'permission.receipt.turn-ended': 'Turn ended without an answer',
      'permission.receipt.turn-failed': 'Turn failed before an answer',
      'permission.receipt.agent-exited': 'Agent exited before an answer',
      'permission.receipt.disconnected': 'Disconnected before an answer',
      'permission.receipt.superseded': 'Replaced by another request',
      'permission.cancel': 'Decline and cancel turn',
      'permission.mode': 'Permissions',
      'permission.mode.title': 'Permission mode',
      'permission.mode.aria': 'Permissions: {mode}. Change permission mode',
      'permission.mode.default': 'Default',
      'permission.mode.accept-edits': 'Accept edits',
      'permission.mode.auto': 'Auto',
      'permission.mode.plan': 'Plan',
      'autoReview.approved': 'Auto-approved',
      'autoReview.approvedMode': 'Auto-approved ({mode})',
      'autoReview.escalated': 'Escalated for review',
      'autoReview.escalatedMode': 'Paused in {mode} mode',
      'autoReview.trigger.effective_grant': 'Matched a permission rule',
      'autoReview.trigger.default_grant': 'Protected by built-in safety rules',
      'autoReview.trigger.cross_project_isolation': 'Target is outside the active workspace',
      'autoReview.trigger.secure_mode': 'Restricted by strict security policy',
      'autoReview.trigger.default_fallback': 'Requires confirmation in this mode',
      'autoReview.trigger.force_ask_hook': 'Requested by a PreToolUse hook',
      'elicitation.title': 'Question',
      'elicitation.submit': 'Submit',
      'elicitation.accept': 'Confirm',
      'elicitation.decline': 'Skip',
      'elicitation.cancel': 'Cancel',
      'elicitation.yes': 'Yes',
      'elicitation.no': 'No',
      'elicitation.otherPlaceholder': 'Type your answer…',
      'elicitation.selectHint': 'Select one',
      'elicitation.multiHint': 'Select one or more',
      'elicitation.receipt': 'Question · {choice} · {title}',
      'elicitation.receipt.user-declined': 'Skipped',
      'elicitation.receipt.user-cancelled': 'Cancelled',
      'elicitation.receipt.turn-cancelled': 'Turn cancelled',
      'elicitation.receipt.turn-ended': 'Turn ended without an answer',
      'elicitation.receipt.turn-failed': 'Turn failed before an answer',
      'elicitation.receipt.agent-exited': 'Agent exited before an answer',
      'elicitation.receipt.disconnected': 'Disconnected before an answer',
      'elicitation.receipt.superseded': 'Replaced by another question',
      'elicitation.url.title': 'Open a link',
      'elicitation.url.host': 'Website',
      'elicitation.url.address': 'Full address',
      'elicitation.url.open': 'Open in new tab',
      'elicitation.url.continue': 'Continue after opening',
      'elicitation.url.opened': 'Open requested · awaiting confirmation',
      'elicitation.url.completed': 'Completed',
      'elicitation.url.punycode': 'This address uses an encoded international domain. Check the hostname before opening it.',
      'elicitation.url.invalid': 'This address is not a safe HTTPS link.',
      'elicitation.url.receipt': 'Link · {choice} · {host}',
      'error.elicitation-missing': 'No question is waiting.',
      'error.elicitation-stale': 'That question is no longer waiting.',
      'error.elicitation-invalid': 'Please complete the required selection or input.',
      'question.optionsTitle': 'Choose an option',
      'question.recommended': 'Recommended',
      'question.otherPlaceholder': 'Other (type your reply)…',
      'question.otherSend': 'Send',
      'question.fillInput': 'Edit in box',
      'question.dismiss': 'Hide options',
      'question.chooseAria': 'Reply with: {label}',
      'diag.open': 'Runtime status',
      'diag.title': 'Runtime',
      'diag.close': 'Close runtime status',
      'diag.overview': 'Session overview',
      'diag.processes': 'Processes and version',
      'diag.session': 'Session',
      'diag.connection': 'Connection',
      'diag.turn': 'Turn',
      'diag.context': 'Context',
      'diag.child': 'This plugin process',
      'diag.agy': 'agy processes',
      'diag.turn.running': 'Running',
      'diag.turn.idle': 'Idle',
      'diag.child.alive': 'Alive',
      'diag.child.dead': 'Exited',
      'diag.pid': 'PID',
      'diag.rss': 'RSS',
      'diag.uptime': 'Uptime',
      'diag.cpu': 'CPU',
      'diag.count': 'Processes',
      'diag.totalRss': 'Total RSS',
      'diag.foreign': 'Outside this plugin',
      'diag.cli': 'Antigravity CLI',
      'diag.cli.installedAt': 'CLI installed',
      'diag.cli.running': 'session {version}',
      'diag.cli.checkUpdate': 'Check for updates',
      'diag.cli.checking': 'Checking for updates…',
      'diag.cli.installUpdate': 'Update to {version}',
      'diag.cli.updating': 'Downloading and installing update…',
      'diag.cli.updateIdle': 'Update status not checked yet.',
      'diag.cli.upToDate': 'Up to date ({version})',
      'diag.cli.updateAvailable': 'Update available: {version}',
      'diag.cli.latestKnown': 'Latest version: {version}',
      'diag.cli.updated': 'Updated to {version}',
      'diag.cli.checkedAt': 'Checked {time}',
      'diag.cli.stopBeforeUpdate': 'End the active session and exit other agy clients before updating.',
      'diag.cli.updateUnavailable': 'Updates require real mode with an absolute CLI command.',
      'diag.cli.updateBusy': 'Close the active Antigravity session or exit the other Antigravity client, then update.',
      'diag.cli.updateProcessCheckUnavailable': 'Could not verify that no Antigravity process is running, so the update was skipped.',
      'diag.cli.updatePlatformUnsupported': 'Automatic updates are not supported on this platform.',
      'diag.cli.updatePermissionDenied': 'Cannot write to the CLI path. Update the binary manually in a terminal.',
      'diag.cli.updateChecksumMismatch': 'Downloaded package checksum verification failed.',
      'diag.cli.updateArchiveInvalid': 'Downloaded package did not contain a valid CLI binary.',
      'diag.cli.updateNetworkError': 'Could not reach the official release server.',
      'diag.cli.updateInProgress': 'An update is already in progress.',
      'diag.cli.updateError': 'CLI update check or installation failed.',
      'diag.cli.updateDisposed': 'This chat instance has been closed.',
      'diag.loading': 'Loading runtime status…',
      'diag.unsupported': 'Runtime diagnostics are not available.',
      'diag.error': 'Runtime diagnostics are unavailable right now.',
      'diag.retry': 'Try again',
      'handoff.action': 'Continue in terminal',
      'handoff.confirm': 'End this page\'s session and continue in a terminal?',
      'handoff.confirmButton': 'Continue',
      'handoff.cancel': 'Cancel',
      'handoff.title': 'Continue in terminal',
      'handoff.guidance': 'Paste it in the terminal on the right. When you come back, use Session history → Continue.',
      'handoff.close': 'Close terminal instructions',
      'handoff.copy': 'Copy command',
      'handoff.unavailable': 'Available when the agent is idle.',
      'fork.action': 'Fork session',
      'fork.confirm': 'Create a new branch from this session? The original session stays unchanged; prior messages will not replay in the branch.',
      'fork.confirmButton': 'Create branch',
      'fork.cancel': 'Cancel',
      'fork.unavailable': 'Available when the agent is idle.',
      'fork.multiRootUnavailable': 'Forking multi-workspace sessions is not supported yet.',
      'usage.title': 'Plan quota',
      'usage.fiveHour': '5-hour',
      'usage.weekly': 'Weekly',
      'usage.reset': 'resets {time}',
      'usage.previousWindow': 'Previous window snapshot; current quota unknown',
      'usage.refresh': 'Refresh',
      'usage.loading': 'Loading quota…',
      'usage.idle': 'Not synced yet. Press Refresh to read the plan quota.',
      'usage.syncedAt': 'Last synced {time}',
      'usage.empty': 'No quota groups reported.',
      'usage.stale': 'Cached quota data',
      'usage.error': 'Quota is unavailable right now.',
      'usage.formatUnsupported': 'Could not read quota from the CLI output. Quota refresh requires Antigravity CLI 1.5.22 or later.',
      'usage.busy': 'Close the active Antigravity session or exit the other Antigravity client, then refresh.',
      'usage.unavailable': 'Quota needs real mode enabled with an absolute CLI command.',
      'usage.cooldown': 'The last quota read failed; wait a moment before retrying.',
      'usage.processCheckUnavailable': 'Could not verify that no Antigravity process is running, so quota was not read.',
      'usage.disposed': 'This chat instance has been closed.',
      'usage.retry': 'Try again',
      'thinking': 'Reasoning',
      'thinking.streaming': 'Reasoning…',
      'plan.title': 'Plan',
      'plan.summary': '{done} of {total} steps',
      'plan.empty': 'Plan is empty',
      'plan.markdown': 'Plan document',
      'plan.path': 'Plan file: {path}',
      'plan.status.pending': 'Pending',
      'plan.status.in_progress': 'In progress',
      'plan.status.completed': 'Completed',
      'plan.dock.progress': 'Plan progress: {done} of {total} steps ({percent}%)',
      'plan.dock.expand': 'Show the full plan',
      'plan.dock.current': 'Current: {step}',
      'plan.dock.complete': 'Plan complete',
      'tools.summary': 'Tools used: {count}',
      'tools.kind.read': 'Read',
      'tools.kind.edit': 'Edit',
      'tools.kind.delete': 'Delete',
      'tools.kind.move': 'Move',
      'tools.kind.search': 'Search',
      'tools.kind.execute': 'Execute',
      'tools.kind.think': 'Think',
      'tools.kind.fetch': 'Fetch',
      'tools.kind.switch_mode': 'Switch mode',
      'tools.kind.other': 'Other',
      'tools.status.pending': 'Pending',
      'tools.status.in_progress': 'In progress',
      'tools.status.completed': 'Completed',
      'tools.status.failed': 'Failed',
      'tools.status.cancelled': 'Cancelled',
      'tools.duration': 'Duration: {duration}',
      'tools.locations': 'Reported locations',
      'tools.diff.files': 'Files with reported diffs: {count}',
      'tools.diff.count': '{count} diff files',
      'tools.diff.countOne': '1 diff file',
      'tools.diff.jump': 'Go to diff: {path}',
      'tools.diff.jumpNumbered': 'Go to diff {number} for {path}',
      'tools.detail.more': 'Show full detail',
      'tools.detail.label': 'Tool detail',
      'tools.diff.before': 'Before',
      'tools.diff.newFile': 'New file',
      'tools.diff.after': 'After',
      'tools.diff.truncated': 'Preview truncated',
      'tools.diff.omitted': 'Some diff previews are omitted',
      'tools.diff.changes': 'Changed lines',
      'tools.diff.statsAria': 'Added lines: {added} · Removed lines: {removed}',
      'tools.diff.statsPartial': 'Preview only — added lines: {added} · removed lines: {removed}',
      'tools.diff.fold': '{count} unchanged lines ({from}–{to})',
      'tools.diff.foldOne': '1 unchanged line ({from}–{to})',
      'tools.diff.foldShow': 'Show the hidden unchanged lines ({from}–{to})',
      'tools.diff.foldHide': 'Hide {count} unchanged lines',
      'subagents.title': 'Subagents',
      'subagents.total': '{count} launched',
      'subagents.active': '{count} active',
      'subagents.none': 'none',
      'subagents.empty': 'No subagent launch recorded in this session.',
      'subagents.unnamed': 'Subagent',
      'subagents.badge': 'Subagents {count}',
      'subagents.badge.title': 'Open runtime panel',
      'subagents.state.running': 'Running',
      'subagents.state.dispatched': 'Dispatched',
      'subagents.state.stuck': 'Possibly stuck',
      'subagents.state.unconfirmed': 'Result unknown',
      'subagents.state.failed': 'Failed',
      'subagents.state.unknown': 'Unknown',
      'subagents.elapsed': 'for {time}',
      'subagents.idle': 'no update for {time}',
      'subagents.more': '+{count} more',
      'subagents.note': 'Inferred from tool calls; the authoritative view is agy /agents.',
      'subagents.state.requires_action': 'Needs action',
      'subagents.state.idle': 'Idle',
      'subagents.state.cancelled': 'Cancelled',
      'subagents.state.cancelling': 'Cancelling…',
      'subagents.cancel': 'Cancel',
      'subagents.cancel.title': 'Cancel this subagent’s current work',
      'subagents.messages': 'Messages between sessions',
      'subagents.root': 'Main session',
      'subagents.other': 'Another session',
      'subagents.unknownParticipant': 'Unknown session',
      'subagents.tools': '{count} tool calls',
      'subagents.truncated': 'Truncated',
      'subagents.protocol.note': 'States are reported by the agent; Cancel stops only this subagent.',
      'resource.link': 'Resource link',
      'resource.embedded': 'Embedded resource',
      'resource.preview': 'Preview',
      'resource.priority': 'Priority: {priority}',
      'resource.truncated': 'Preview truncated',
      'session.title': '{title}',
      'session.current': 'Current session',
      'session.suspendedTitle': 'Suspended session',
      'session.suspendedNamed': 'Suspended: {title}',
      'session.connecting': 'Connecting session…',
      'session.menu.label': 'Sessions',
      'session.menu.open': 'Open session menu',
      'session.menu.close': 'Close session menu',
      'session.menu.new': 'New session',
      'session.menu.replaces': 'End the current session in {current} and start a new one in {project}?',
      'session.menu.confirmNew': 'End and create',
      'session.menu.keepCurrent': 'Keep current',
      'session.menu.live': 'Live session',
      'session.menu.saved': 'Chat history',
      'session.menu.backProjects': 'Back to projects',
      'session.menu.empty': 'No saved conversations yet.',
      'session.menu.turnBusy': 'Wait for the current turn to finish before opening history.',
      'tools.unsuccessful': '{summary} · {count} failed or cancelled',
      'activity.running': 'Running: {title}',
      'activity.waiting': 'Waiting for confirmation: {title}',
      'activity.waitingResponse': 'Waiting for a response…',
      'activity.openTool': 'Show tool details: {title}',
      'activity.done': 'Turn finished',
      'stopReason.maxTokens': 'Stopped at output token limit',
      'stopReason.maxTurnRequests': 'Stopped at the request limit for this turn',
      'stopReason.refusal': 'The agent declined to continue responding',
      'stopReason.cancelled': 'Turn cancelled',
      'scroll.bottom': 'Scroll to bottom',
      'turnNav.label': 'Turns',
      'turnNav.close': 'Close turn navigation',
      'scroll.transcript': 'Conversation messages',
      'turnNav.turn': 'Turn {number}',
      'turnNav.prompt': 'Turn {number}: {prompt}',
      'attach.preview': 'Preview {name}',
      'attach.answerImage': 'Agent image {index}',
      'attach.closePreview': 'Close preview',
      'markdown.copy': 'Copy code',
      'copy.message': 'Copy message',
      'copy.copied': 'Copied',
      'copy.failed': 'Copy failed',
      'attachments.count': 'Attachments ({count})',
      'attach.reason.offline': 'Start a session to add attachments.',
      'attach.reason.unsupported': 'This agent accepts neither images nor embedded files.',
      'attach.reason.busy': 'Available when the current action finishes.',
      'attach.reason.limit': 'This message already has the maximum number of attachments.',
      'attach.reading': 'Reading attachments…',
      'attach.truncated': 'Only the first {max} attachments were added; the rest were ignored.',
      'drop.outside': 'Drop files on the message box to attach them.',
      'notice.disconnected': 'Session ended — reconnecting starts a new one',
      'notice.idleSuspended': 'Session suspended after inactivity — send a message or click Resume now to continue',
      'notice.forked': 'Inherited conversation context; prior messages are not replayed in this branch.',
      'notice.prompt-failed': 'The agent request failed.',
      'notice.session-unavailable': 'This session is no longer available. Please reconnect.',
      'notice.permission-options-missing': 'The agent offered no permission option, so the request was cancelled.',
      'acpNotice.title': 'Agent notice',
      'compaction.title': 'Context compaction',
      'compaction.status.in_progress': 'Compacting…',
      'compaction.status.completed': 'Compacted',
      'compaction.status.failed': 'Compaction failed',
      'compaction.status.cancelled': 'Compaction cancelled',
      'compaction.summary': 'Summary',
      'compaction.truncated': 'The summary was truncated by the display limit.',
      'compaction.mediaOmitted': 'Non-text summary content was omitted.',
      'compaction.closed.disconnected': 'The connection ended before this compaction finished.',
      'compaction.closed.agent-exited': 'The agent exited before this compaction finished.',
      'error.generic': 'Something failed: {message}',
      'error.unreachable': 'The chat service is not reachable. Check that the plugin is active.',
      'error.request': 'Request failed: {message}',
      'error.session-changed': 'The conversation or workspace changed. The message was not sent.',
      'error.send-fence-stale': 'This page is out of date with the conversation. Refresh it before sending.',
      'error.send-limit': 'This conversation has reached its accepted-message limit for the current connection. Resume or reconnect to continue sending.',
      'error.request-conflict': 'That request key was already used for a different message. Check the conversation before sending again.',
      'error.possibly-sent': 'The connection failed, so this message may or may not have been sent. Check the conversation, then retry; an unchanged retry reuses the same request key and cannot send it twice.',
      'error.send-uncertain': 'The conversation was re-established, so this message may already have been sent. It was not resent automatically. Use Undo to review it before sending again.',
      'error.real-disabled': 'Real mode is disabled in this plugin config.',
      'error.real-command-missing': 'Real mode needs a command in this plugin config.',
      'error.already-connected': 'A conversation is already running.',
      'error.disposed': 'This plugin instance is no longer active.',
      'error.not-connected': 'Start a session first.',
      'error.busy': 'Antigravity is busy. Wait for the turn to finish, or exit the other Antigravity client.',
      'error.process-check-unavailable': 'Real mode requires a Linux Host that can check for other Antigravity processes.',
      'error.queue-full': 'A message is already queued. Wait for it to send, or edit it in place.',
      'error.queue-held': 'A message is waiting unsent. Edit it, send it now, or take it back.',
      'error.queue-busy': 'Wait for the current request to finish before queuing.',
      'error.queue-stale': 'The connection is stale; wait for it to recover before queuing.',
      'error.queue-cancelling': 'This turn is already being cancelled.',
      'error.attach-reading': 'Attachments are still being read.',
      'error.attachment-unavailable': 'Attachments are not available right now.',
      'error.attachment-busy': 'Wait for the current action to finish before attaching files.',
      'error.attachment-truncated': 'Some selected attachments were ignored because the message is full.',
      'error.attachment-session-changed': 'Attachments were not added because the session or workspace changed.',
      'error.drop-outside': 'Drop files on the message box to attach them.',
      'error.queue-turn': 'The running turn cannot be identified, so the message was not queued.',
      'error.empty-message': 'Type a message or add an attachment.',
      'error.attachment-invalid': 'That attachment could not be read.',
      'error.attachment-too-large': 'That attachment is larger than the configured limit.',
      'error.attachment-image-unsupported': 'The agent does not accept image attachments.',
      'error.attachment-embed-unsupported': 'The agent does not accept embedded file attachments.',
      'error.attachment-count': 'Too many attachments for one message.',
      'error.attachment-restored-overflow': 'Restored more attachments than one message allows; remove some before sending.',
      'error.permission-missing': 'No permission request is waiting.',
      'error.permission-stale': 'That request is no longer waiting. Review the current card before answering.',
      'error.permission-unknown': 'That option was not offered by the agent.',
      'error.agent-exited': 'The agent process stopped.',
      'error.connect-failed': 'The agent could not be reached.',
      'error.auth-required': 'Authentication required. Sign in with agy outside this sidebar, then retry.',
      'error.auth-methods': '{hint} Methods reported by the agent: {methods}',
      'error.auth-more': '{methods}, plus {count} more',
      'error.timeout': 'The agent did not answer in time.',
      'error.spawn-failed': 'The agent program could not be started.',
      'error.config-invalid': 'The plugin configuration is not usable.',
      'error.invalid-request': 'The request was rejected.',
      'error.request-too-large': 'The request was too large.',
      'error.internal': 'The chat service failed.',
      'error.idle': 'The agent is not answering.',
      'project.label': 'Project',
      'project.choose': 'Project and saved conversations',
      'project.chooseWithAdditional': 'Project, additional workspaces and saved conversations',
      'project.additional': 'Additional workspaces',
      'project.additionalCount': '+{count} workspaces',
      'project.additionalOne': '+1 workspace',
      'project.additionalHelp': 'Choose up to eight registered workspaces for the new session.',
      'error.additional-directories-invalid': 'Choose distinct registered workspaces other than the primary project.',
      'error.additional-directories-unsupported': 'This agent cannot confirm support for the selected additional workspaces.',
      'error.additional-directories-changed': 'The additional workspace list changed. Open the native session list and confirm it again.',
      'project.connected': 'Connected folder',
      'project.defaultSuffix': ' (default)',
      'config.model': 'Model',
      'config.thought_level': 'Thinking level',
      'menu.open': 'Commands',
      'menu.title': 'Command menu',
      'menu.search': 'Search commands…',
      'menu.searchChoices': 'Search choices…',
      'menu.searchAria': 'Filter this list',
      'menu.groupCommands': 'Agent commands',
      'menu.groupOptions': 'Session options',
      'menu.empty': 'No matching command or option.',
      'menu.none': 'The agent has not announced any command or session option.',
      'menu.needsSession': 'Start a session to see the commands and options the agent announces.',
      'menu.connecting': 'Waiting for the agent to announce its commands…',
      'menu.back': 'Back',
      'menu.close': 'Close command menu',
      'menu.current': 'current',
      'menu.choose': 'Choose {label}',
      'menu.busy': 'Available when the agent is idle',
      'menu.busyNote': 'Agent is busy; your selection will switch automatically after this turn.',
      'menu.pendingSwitch': 'Will switch after this turn',
      'menu.pendingTag': 'Pending',
      'error.config-option-unknown': 'The agent does not offer that option.',
      'error.config-value-unknown': 'The agent does not offer that value.',
      'error.config-option-invalid': 'The agent rejected that option change.',
      'error.option-invalid': 'The agent did not offer that value.',
      'error.option-failed': 'The agent could not apply that option.',
      'error.resume-options-changed': 'Some settings could not be restored. Check the current settings before sending.',
      'resumeOptions.model': 'Model',
      'resumeOptions.mode': 'Permission mode',
      'resumeOptions.unreported': 'Not reported',
      'resumeOptions.send': 'Send with current settings',
      'resumeOptions.review': 'Nothing was sent. You can change the settings below or explicitly send with the current settings.',
      'resumeOptions.change': '{option}: previously {previous}; now {current}',
      'error.project-invalid': 'Choose one of the offered project folders.',
      'error.project-unavailable': 'That project folder is not available.',
      'error.sessions-failed': 'The saved sessions could not be read.',
      'error.sessions-unsupported': 'The agent does not support listing saved sessions.',
      'error.list-unsupported': 'The agent does not support listing saved sessions.',
      'error.resume-invalid': 'The chat service returned no usable session view.',
      'error.resume-failed': 'That saved session could not be continued.',
      'error.resume-unsupported': 'The agent does not support continuing a saved session.',
      'error.session-unknown': 'The agent no longer knows that session.',
      'error.session-not-found': 'The agent no longer knows that session.',
      'error.session-unavailable': 'This session is no longer available. Please reconnect.',
      'error.session-invalid': 'The agent returned no usable session view.',
      'error.session-mismatch': 'The agent continued a different session than the one chosen.',
      'error.fork-unsupported': 'The agent does not support forking sessions.',
      'error.fork-multi-root-unsupported': 'Forking multi-workspace sessions is not supported yet.',
      'error.fork-invalid': 'The agent did not return a usable forked session.',
      'error.fork-failed': 'The session could not be forked.',
      'history.project': 'Project: {name}',
      'history.otherClient': 'Starts agy. Close this session in other clients first.',
      'more.open': 'More',
      'more.close': 'Close menu',
      'history.resuming': 'Starting agy…',
      'history.close': 'Close history list',
      'history.retry': 'Try again',
      'history.untitled': 'Untitled session',
      'history.updated': 'Updated {time}',
      'history.local.open': 'History',
      'history.local.title': 'History',
      'history.local.note': 'Only conversations saved in DSH are listed.',
      'history.local.loading': 'Loading saved history…',
      'history.local.empty': 'This project has no transcripts saved in DSH yet.',
      'history.local.unavailable': 'Saved history is not available in this build.',
      'history.local.busy': 'Opening saved history…',
      'history.local.truncated': 'Showing the most recent conversations',
      'history.local.messageCount': '{count} messages',
      'history.local.openNamed': 'Open saved conversation {title}',
      'history.local.delete': 'Delete local record',
      'history.local.deleteConfirm': 'Confirm delete',
      'history.local.deleteNamed': 'Delete saved conversation {title}',
      'history.local.deleteConfirmNamed': 'Confirm deleting saved conversation {title}',
      'history.local.search': 'Search conversations',
      'history.local.clear': 'Clear search',
      'history.local.noResults': 'No conversations match your search.',
      'history.local.searchTruncated': 'Matches come from the conversations scanned so far; older text was not searched.',
      'history.local.count': '{count} conversations',
      'history.local.matches': '{count} of {total} conversations',
      'history.local.view': 'View',
      'history.local.cancelDelete': 'Cancel',
      'history.local.deleteNote': 'Delete the DSH copy of “{title}”? The session in agy will not be deleted.',
      'history.local.deleting': 'Deleting…',
      'history.local.deleted': 'Local record “{title}” removed.',
      'history.viewing': 'Read-only history',
      'history.closePreview': 'Close history preview',
      'history.closeView': 'Back to history list',
      'history.continueView': 'Continue chat',
      'history.continueUnavailable': 'This conversation cannot be resumed.',
      'history.continueLive': 'End the live session before continuing another.',
      'history.continueReplaces': 'End the current session in {current} and continue this saved conversation?',
      'history.confirmContinue': 'End and continue',
      'history.viewingEmpty': 'This saved conversation has no messages.',
      'placeholder.viewing': 'Saved history is read-only',
      'error.history-invalid': 'The saved history could not be read.',
      'error.history-unavailable': 'Saved history is not available in this build.',
      'error.history-failed': 'The saved history request failed.',
      'error.history-not-found': 'That saved conversation is no longer available.',
      'resumed.note': 'Session continued',
      'resumed.title': 'Continued: {title}',
      'stats.turns': '{turns} turns',
      'stats.turnsTools': '{turns} turns {tools} tools',
      'stats.tokCount': '{count} tok',
      'stats.cacheHit': 'Cache hit {percent}%',
      'stats.activity.title': 'Session activity',
      'stats.activity.turns': 'Completed turns',
      'stats.activity.tools': 'Tool calls',
      'stats.activity.duration': 'Total duration',
      'stats.activity.output': 'Output tokens',
      'stats.usage.title': 'Token usage',
      'stats.usage.cacheHit': 'Cache hit',
      'stats.usage.input': 'Input',
      'stats.usage.cacheRead': 'Cache read',
      'stats.usage.cacheWrite': 'Cache write',
      'stats.usage.thought': 'Thinking',
      'stats.usage.output': 'Output',
      'stats.context.headline': '{percent}% of context used',
      'stats.context.cost': 'Estimated cost',
      'settings.title': 'Antigravity connection',
      'settings.openFromChat': 'Plugin settings',
      'settings.readOnly': 'This profile is read-only.',
      'settings.loading': 'Loading current settings…',
      'settings.loadError': 'Could not read the current settings.',
      'settings.retry': 'Try again',
      'settings.reload': 'Reload',
      'settings.realUnavailable': 'CLI sessions require a Linux host.',
      'settings.command': 'Antigravity CLI path',
      'settings.commandPlaceholder': 'Absolute path, or leave blank to auto-detect',
      'settings.limits': 'Session limits',
      'settings.updates': 'CLI updates',
      'settings.updateSavePath': 'Enable the CLI and save its absolute path first.',
      'settings.updateUnsavedPath': 'Save the new CLI path first.',
      'settings.discover': 'Check path',
      'settings.discovering': 'Checking…',
      'settings.candidateFound': 'File found at {path}',
      'settings.candidateSource': 'Source: {source}',
      'settings.candidateNoneSearch': 'agy not found. Install it on the DSH host, then check again.',
      'settings.candidateNoneAt': 'No agy executable was found at {path}. The file must exist and be named agy (agy.exe on Windows).',
      'settings.source.configured': 'the path you entered',
      'settings.source.default': 'the usual install location',
      'settings.source.path': 'PATH',
      'settings.useCandidate': 'Use this path',
      'settings.idleTimeout': 'Stop the agy CLI after idle time (minutes)',
      'settings.idleTimeoutHint': '0 disables the timeout.',
      'settings.maxAttachment': 'Max size per attachment (MB)',
      'settings.save': 'Save settings',
      'settings.saveAndEnable': 'Save and enable CLI',
      'settings.saving': 'Saving…',
      'settings.saved': 'Saved.',
      'settings.savedRefetchFailed': 'Saved. Reload this page to confirm the new settings.',
      'settings.noChanges': 'No changes to save.',
      'settings.reloadConfirm': 'Unsaved changes will be lost. Reload anyway?',
      'settings.reloadDiscard': 'Discard and reload',
      'settings.keepEditing': 'Keep editing',
      'settings.docsLink': 'Official install guide',
      'settings.error.generic': 'The settings request failed.',
      'settings.error.withMessage': 'The settings request failed: {message}',
      'settings.error.busy': 'The plugin is busy with another settings operation. Wait for it to finish, then save again.',
      'settings.error.session-active': 'End the active session from More → End session, wait for Antigravity to exit, then save.',
      'settings.error.not-writable': 'This profile does not allow saving plugin settings here.',
      'settings.error.platform-unsupported': 'Real sessions are not available on this host.',
      'settings.error.command-not-found': 'No executable was found at that path.',
      'settings.error.cli-not-found-blank': 'No agy executable was found in the default install locations or PATH. Install the official CLI on the DSH Host, run agy once to sign in, then save again.',
      'settings.error.cli-not-found-at': 'No agy executable was found at {path}. The file must exist and be named agy (agy.exe on Windows).',
      'settings.error.command-not-absolute': 'Enter an absolute path to the Antigravity CLI.',
      'settings.error.invalid-number': 'Enter valid numbers for idle timeout and attachment size.',
      'settings.error.idle-timeout-out-of-range': 'Enter 0, or approximately 0.000833333 to 1440 minutes.',
      'settings.error.attachment-size-out-of-range': 'Enter 0.000001 to 4.194304 MB.',
      'settings.error.invalid-value': 'One of the values is not valid for this setting.',
      'settings.error.save-failed': 'The settings could not be saved.',
    }
    const ZH = {
      panel: 'Antigravity',
      'composer.label': '消息',
      'composer.context': '上下文 {value}',
      'status.idle': '未连接',
      'status.suspended': '已挂起',
      'status.loading': '检查中…',
      'status.stale': '重新连接中…',
      'status.connecting': '连接中…',
      'status.ready': '已就绪',
      'status.working': '回答中…',
      'status.error': '出错',
      'sync.paused': '已暂停同步 · 点击刷新',
      'sync.resume': '恢复同步并立即刷新状态',
      'mode.offline': '离线替身',
      'mode.real': '真实连接',
      'meta.protocol': 'ACP v{version}',
      'action.connect': '启动会话',
      'action.resumeIdle': '立即恢复',
      'action.disconnect': '结束会话',
      'action.cancel': '取消本轮',
      'action.send': '发送',
      'action.attach': '添加附件',
      'action.remove': '移除 {name}',
      'action.close': '返回对话',
      'action.dismiss': '关闭',
      'empty.loading': '正在加载…',
      'empty.connecting': '正在启动会话…',
      'empty.greeting': '有什么可以帮忙的？',
      'placeholder.ready': '描述你想要构建的内容，/调用指令',
      'placeholder.idleResumable': '发消息即恢复会话…',
      'idle.badge': '已挂起',
      'idle.banner': '原会话长时间未操作已挂起，发送消息或点击恢复即可继续',
      'placeholder.loading': '正在等待聊天服务…',
      'placeholder.unavailable': '无法访问聊天服务。',
      'placeholder.working': '写下一条消息…',
      'draft.waiting': '按 Enter 排队，本轮结束后发送',
      'queue.queued': '已排队 · 本轮结束后发送',
      'queue.sending': '正在发送排队消息…',
      'queue.held': '未发送 · {reason}',
      'queue.action': '排队到本轮结束后发送',
      'queue.send': '发送',
      'queue.undo': '取回',
      'queue.edit': '编辑排队消息',
      'queue.editAction': '编辑',
      'queue.save': '保存',
      'queue.cancelEdit': '取消',
      'queue.editing': '编辑中 · 本轮结束后发送',
      'queue.full': '已有一条排队消息，请等待自动发送，或直接编辑。',
      'queue.heldFull': '已有一条未发送消息，可直接编辑、立即发送，或取回。',
      'queue.wait': '本轮状态稳定后可用。',
      'queue.wait.sending': '等待当前操作完成。',
      'queue.wait.stale': '等待连接恢复。',
      'queue.wait.cancelling': '本轮正在取消。',
      'queue.wait.limit': '附件超过单条消息上限（最多 {max} 个）。',
      'queue.attachmentsOnly': '仅附件',
      'queue.reason.cancelled': '本轮已取消',
      'queue.reason.error': '本轮失败',
      'queue.reason.disconnected': '会话已结束',
      'queue.reason.session': '会话或工作区已切换',
      'queue.reason.turn': '本轮非正常结束',
      'queue.reason.history': '已打开历史对话',
      'queue.reason.possibly-sent': '连接中断，消息可能已送达；重发前请查阅对话',
      'queue.reason.busy': '另一条回复正在生成',
      'queue.reason.send-limit': '当前连接已达到可接受的发送条数上限，请续接或重新连接后继续',
      'queue.reason.generic': '未自动发送',
      'queue.undoOverflow': '恢复后附件超过 {max} 个，请移除一些再发送。',
      'drop.hint': '松开以添加附件',
      'permission.title': '请求权限',
      'permission.body': 'agent 在执行前询问：{title}',
      'permission.kind': '操作类型：{kind}',
      'permission.target': 'agent 未提供目标',
      'permission.diffCount': '已显示 {count} 段差异预览',
      'permission.diffPosition': '预览 {index}/{count}',
      'permission.diffIncomplete': '部分变更已省略或截断。',
      'permission.diffWholeOperation': '你的选择适用于整项操作。',
      'permission.receipt': '权限 · {choice} · {title}',
      'permission.receipt.cancelled': '请求已取消',
      'permission.receipt.user-declined': '已拒绝并取消本轮',
      'permission.receipt.turn-ended': '本轮结束，未答复',
      'permission.receipt.turn-failed': '本轮失败，未答复',
      'permission.receipt.agent-exited': 'agent 已退出，未答复',
      'permission.receipt.disconnected': '连接已断开，未答复',
      'permission.receipt.superseded': '已被另一项请求替代',
      'permission.cancel': '拒绝并取消本轮',
      'permission.mode': '权限',
      'permission.mode.title': '权限模式',
      'permission.mode.aria': '权限：{mode}。更改权限模式',
      'permission.mode.default': '默认',
      'permission.mode.accept-edits': '自动接受编辑',
      'permission.mode.auto': '自动',
      'permission.mode.plan': '计划',
      'autoReview.approved': '已自动批准',
      'autoReview.approvedMode': '已自动批准（{mode}）',
      'autoReview.escalated': '已转为人工确认',
      'autoReview.escalatedMode': '在「{mode}」模式下暂停询问',
      'autoReview.trigger.effective_grant': '命中权限规则',
      'autoReview.trigger.default_grant': '受内置安全规则保护',
      'autoReview.trigger.cross_project_isolation': '目标位于当前工作区之外',
      'autoReview.trigger.secure_mode': '受严格安全策略限制',
      'autoReview.trigger.default_fallback': '当前模式下该操作需要确认',
      'autoReview.trigger.force_ask_hook': '由 PreToolUse 钩子要求确认',
      'elicitation.title': '提问',
      'elicitation.submit': '提交',
      'elicitation.accept': '确认',
      'elicitation.decline': '跳过',
      'elicitation.cancel': '取消',
      'elicitation.yes': '是',
      'elicitation.no': '否',
      'elicitation.otherPlaceholder': '输入你的回答…',
      'elicitation.selectHint': '选择一项',
      'elicitation.multiHint': '可多选',
      'elicitation.receipt': '提问 · {choice} · {title}',
      'elicitation.receipt.user-declined': '已跳过',
      'elicitation.receipt.user-cancelled': '已取消',
      'elicitation.receipt.turn-cancelled': '本轮已取消',
      'elicitation.receipt.turn-ended': '本轮结束，未答复',
      'elicitation.receipt.turn-failed': '本轮失败，未答复',
      'elicitation.receipt.agent-exited': 'agent 已退出，未答复',
      'elicitation.receipt.disconnected': '连接已断开，未答复',
      'elicitation.receipt.superseded': '已被另一个提问替代',
      'elicitation.url.title': '打开链接',
      'elicitation.url.host': '网站',
      'elicitation.url.address': '完整地址',
      'elicitation.url.open': '在新标签页打开',
      'elicitation.url.continue': '打开后继续',
      'elicitation.url.opened': '已请求打开，等待确认',
      'elicitation.url.completed': '已完成',
      'elicitation.url.punycode': '该地址使用转码的国际域名，打开前请核对主机名。',
      'elicitation.url.invalid': '该地址不是安全的 HTTPS 链接。',
      'elicitation.url.receipt': '链接 · {choice} · {host}',
      'error.elicitation-missing': '当前没有等待中的提问。',
      'error.elicitation-stale': '该提问已不再等待答复。',
      'error.elicitation-invalid': '请完成必选或必填项。',
      'question.optionsTitle': '快捷选择',
      'question.recommended': '推荐',
      'question.otherPlaceholder': '其他（输入自定义回复）…',
      'question.otherSend': '发送',
      'question.fillInput': '填入输入框',
      'question.dismiss': '收起选项',
      'question.chooseAria': '回复：{label}',
      'diag.open': '运行状态',
      'diag.title': '运行状态',
      'diag.close': '关闭运行状态',
      'diag.overview': '会话概览',
      'diag.processes': '进程与版本',
      'diag.session': '会话状态',
      'diag.connection': '连接模式',
      'diag.turn': '本轮',
      'diag.context': '上下文',
      'diag.child': '本插件进程',
      'diag.agy': '系统内 agy 进程',
      'diag.turn.running': '运行中',
      'diag.turn.idle': '空闲',
      'diag.child.alive': '存活',
      'diag.child.dead': '已退出',
      'diag.pid': 'PID',
      'diag.rss': '内存',
      'diag.uptime': '运行时长',
      'diag.cpu': 'CPU',
      'diag.count': '数量',
      'diag.totalRss': '总内存',
      'diag.foreign': '非本插件进程',
      'diag.cli': 'Antigravity CLI 版本',
      'diag.cli.installedAt': '安装时间',
      'diag.cli.running': '当前会话 {version}',
      'diag.cli.checkUpdate': '检查更新',
      'diag.cli.checking': '正在检查更新…',
      'diag.cli.installUpdate': '更新到 {version}',
      'diag.cli.updating': '正在下载并安装更新…',
      'diag.cli.updateIdle': '尚未检查更新',
      'diag.cli.upToDate': '已是最新版本 ({version})',
      'diag.cli.updateAvailable': '发现新版本 {version}',
      'diag.cli.latestKnown': '最新版本：{version}',
      'diag.cli.updated': '已更新至 {version}',
      'diag.cli.checkedAt': '检查于 {time}',
      'diag.cli.stopBeforeUpdate': '更新前请先结束当前会话并退出其他 agy 进程。',
      'diag.cli.updateUnavailable': '仅启用 real 模式并配置绝对 CLI 路径后可检查或安装更新。',
      'diag.cli.updateBusy': '请先结束当前 Antigravity 会话，或退出另一个 Antigravity 客户端，再更新。',
      'diag.cli.updateProcessCheckUnavailable': '无法确认当前没有 Antigravity 进程在运行，已跳过更新。',
      'diag.cli.updatePlatformUnsupported': '当前平台暂不支持自动更新。',
      'diag.cli.updatePermissionDenied': '没有写入该 CLI 路径的权限，请在终端手动更新。',
      'diag.cli.updateChecksumMismatch': '下载包校验失败，已中止更新。',
      'diag.cli.updateArchiveInvalid': '下载包中未找到有效的 CLI 可执行文件。',
      'diag.cli.updateNetworkError': '无法连接官方发布服务器。',
      'diag.cli.updateInProgress': '正在执行更新，请稍候。',
      'diag.cli.updateError': '检查或安装更新失败。',
      'diag.cli.updateDisposed': '此聊天实例已关闭。',
      'diag.loading': '正在获取运行状态…',
      'diag.unsupported': '运行状态诊断不可用。',
      'diag.error': '暂时无法获取运行状态。',
      'diag.retry': '重试',
      'handoff.action': '在终端继续',
      'handoff.confirm': '结束本页会话并在终端继续？',
      'handoff.confirmButton': '继续',
      'handoff.cancel': '取消',
      'handoff.title': '在终端继续',
      'handoff.guidance': '在右侧终端粘贴运行；回来后用「历史会话 → 继续」接回。',
      'handoff.close': '关闭终端继续说明',
      'handoff.copy': '复制命令',
      'handoff.unavailable': 'agent 空闲时可用。',
      'fork.action': '从当前会话创建分支',
      'fork.confirm': '基于当前会话创建新分支？原会话保持不变；已继承上下文，旧消息不在分支中重放。',
      'fork.confirmButton': '创建分支',
      'fork.cancel': '取消',
      'fork.unavailable': 'agent 空闲时可用。',
      'fork.multiRootUnavailable': '暂不支持对多工作区会话创建分支。',
      'usage.title': '套餐额度',
      'usage.fiveHour': '5 小时',
      'usage.weekly': '每周',
      'usage.reset': '{time} 重置',
      'usage.previousWindow': '上一窗口快照，当前额度未知',
      'usage.refresh': '刷新',
      'usage.loading': '正在获取套餐额度…',
      'usage.idle': '尚未同步，点「刷新」查询套餐额度。',
      'usage.syncedAt': '上次同步于 {time}',
      'usage.empty': '没有可用的套餐额度分组。',
      'usage.stale': '当前为缓存的额度数据',
      'usage.error': '暂时无法获取套餐额度。',
      'usage.formatUnsupported': '无法从 CLI 输出中识别套餐额度。额度刷新需要 Antigravity CLI 1.5.22 或更新版本。',
      'usage.busy': '请先结束当前 Antigravity 会话，或退出另一个 Antigravity 客户端，再刷新。',
      'usage.unavailable': '套餐额度需要启用 real 模式并配置绝对命令路径。',
      'usage.cooldown': '上次额度读取失败，请稍后再试。',
      'usage.processCheckUnavailable': '无法确认当前没有 Antigravity 进程在运行，已跳过额度读取。',
      'usage.disposed': '此聊天实例已关闭。',
      'usage.retry': '重试',
      'thinking': '思考过程',
      'thinking.streaming': '思考中…',
      'plan.title': '计划',
      'plan.summary': '{done}/{total} 步完成',
      'plan.empty': '计划为空',
      'plan.markdown': '计划文档',
      'plan.path': '计划文件：{path}',
      'plan.status.pending': '待处理',
      'plan.status.in_progress': '进行中',
      'plan.status.completed': '已完成',
      'plan.dock.progress': '计划进度：{done}/{total} 步（{percent}%）',
      'plan.dock.expand': '展开完整计划',
      'plan.dock.current': '当前：{step}',
      'plan.dock.complete': '计划已完成',
      'tools.summary': '调用了 {count} 个工具',
      'tools.kind.read': '读取',
      'tools.kind.edit': '编辑',
      'tools.kind.delete': '删除',
      'tools.kind.move': '移动',
      'tools.kind.search': '搜索',
      'tools.kind.execute': '执行',
      'tools.kind.think': '思考',
      'tools.kind.fetch': '获取',
      'tools.kind.switch_mode': '切换模式',
      'tools.kind.other': '其他',
      'tools.status.pending': '待处理',
      'tools.status.in_progress': '进行中',
      'tools.status.completed': '已完成',
      'tools.status.failed': '失败',
      'tools.status.cancelled': '已取消',
      'tools.duration': '耗时：{duration}',
      'tools.locations': '报告的文件位置',
      'tools.diff.files': '报告了 {count} 个文件的差异',
      'tools.diff.count': '{count} 个差异文件',
      'tools.diff.countOne': '1 个差异文件',
      'tools.diff.jump': '跳到差异：{path}',
      'tools.diff.jumpNumbered': '跳到 {path} 的第 {number} 份差异',
      'tools.detail.more': '展开完整详情',
      'tools.detail.label': '工具详情',
      'tools.diff.before': '修改前',
      'tools.diff.newFile': '新文件',
      'tools.diff.after': '修改后',
      'tools.diff.truncated': '预览已截断',
      'tools.diff.omitted': '部分差异预览已省略',
      'tools.diff.changes': '变动的行',
      'tools.diff.statsAria': '新增 {added} 行 · 删除 {removed} 行',
      'tools.diff.statsPartial': '仅统计可见预览 — 新增 {added} 行 · 删除 {removed} 行',
      'tools.diff.fold': '{count} 行未修改（第 {from}–{to} 行）',
      'tools.diff.foldOne': '1 行未修改（第 {from}–{to} 行）',
      'tools.diff.foldShow': '展开被折叠的未修改内容（第 {from}–{to} 行）',
      'tools.diff.foldHide': '收起 {count} 行未修改内容',
      'subagents.title': '子代理',
      'subagents.total': '共派出 {count} 个',
      'subagents.active': '{count} 个进行中',
      'subagents.none': '无',
      'subagents.empty': '本次会话还没有子代理记录。',
      'subagents.unnamed': '子代理',
      'subagents.badge': '子代理 {count}',
      'subagents.badge.title': '打开运行面板',
      'subagents.state.running': '进行中',
      'subagents.state.dispatched': '已派出',
      'subagents.state.stuck': '可能卡住',
      'subagents.state.unconfirmed': '结果未确认',
      'subagents.state.failed': '失败',
      'subagents.state.unknown': '状态未知',
      'subagents.elapsed': '已运行 {time}',
      'subagents.idle': '{time} 无更新',
      'subagents.more': '还有 {count} 个',
      'subagents.note': '状态由工具调用推断；权威状态见 agy 的 /agents 面板。',
      'subagents.state.requires_action': '需要处理',
      'subagents.state.idle': '空闲',
      'subagents.state.cancelled': '已取消',
      'subagents.state.cancelling': '正在取消…',
      'subagents.cancel': '取消',
      'subagents.cancel.title': '取消这个子代理当前的工作',
      'subagents.messages': '会话间消息',
      'subagents.root': '主会话',
      'subagents.other': '另一会话',
      'subagents.unknownParticipant': '未知会话',
      'subagents.tools': '{count} 次工具调用',
      'subagents.truncated': '已截断',
      'subagents.protocol.note': '状态由 agent 上报；取消只停止这个子代理。',
      'resource.link': '资源链接',
      'resource.embedded': '内嵌资源',
      'resource.preview': '预览',
      'resource.priority': '优先级：{priority}',
      'resource.truncated': '预览已截断',
      'session.title': '{title}',
      'session.current': '当前会话',
      'session.suspendedTitle': '已挂起会话',
      'session.suspendedNamed': '已挂起：{title}',
      'session.connecting': '正在建立会话…',
      'session.menu.label': '会话',
      'session.menu.open': '打开会话菜单',
      'session.menu.close': '关闭会话菜单',
      'session.menu.new': '新建会话',
      'session.menu.replaces': '结束 {current} 的当前会话，在 {project} 新建会话？',
      'session.menu.confirmNew': '结束并新建',
      'session.menu.keepCurrent': '保留当前会话',
      'session.menu.live': '当前会话',
      'session.menu.saved': '历史会话',
      'session.menu.backProjects': '返回项目',
      'session.menu.empty': '暂无已保存的会话。',
      'session.menu.turnBusy': '当前轮次完成后才能查看历史会话。',
      'tools.unsuccessful': '{summary} · {count} 个失败或取消',
      'activity.running': '正在执行：{title}',
      'activity.waiting': '等待确认：{title}',
      'activity.waitingResponse': '等待回应…',
      'activity.openTool': '查看工具详情：{title}',
      'activity.done': '本轮已结束',
      'stopReason.maxTokens': '已达到输出长度上限',
      'stopReason.maxTurnRequests': '已达到本轮请求上限',
      'stopReason.refusal': 'Agent 拒绝继续回复',
      'stopReason.cancelled': '本轮已取消',
      'scroll.bottom': '回到底部',
      'turnNav.label': '轮次导航',
      'turnNav.close': '关闭轮次导航',
      'scroll.transcript': '会话记录',
      'turnNav.turn': '第 {number} 轮',
      'turnNav.prompt': '第 {number} 轮：{prompt}',
      'attach.preview': '预览 {name}',
      'attach.answerImage': 'agent 图片 {index}',
      'attach.closePreview': '关闭预览',
      'markdown.copy': '复制代码',
      'copy.message': '复制消息',
      'copy.copied': '已复制',
      'copy.failed': '复制失败',
      'attachments.count': '附件（{count}）',
      'attach.reason.offline': '启动会话后才能添加附件。',
      'attach.reason.unsupported': '该 agent 既不接受图片也不接受内嵌文件。',
      'attach.reason.busy': '当前操作结束后可用。',
      'attach.reason.limit': '本条消息的附件数量已达上限。',
      'attach.reading': '正在读取附件…',
      'attach.truncated': '只添加了前 {max} 个附件，其余已忽略。',
      'drop.outside': '请将文件拖到输入框以添加附件。',
      'notice.disconnected': '会话已结束，重新连接将开始新会话',
      'notice.idleSuspended': '会话因长时间未操作已挂起，发消息或点击「立即恢复」即可继续原会话',
      'notice.forked': '已继承上下文，旧消息不在分支中重放',
      'notice.prompt-failed': 'agent 请求失败。',
      'notice.session-unavailable': '该会话已不可用，请重新连接',
      'notice.permission-options-missing': 'agent 没有提供任何权限选项，已按取消处理。',
      'acpNotice.title': 'agent 通知',
      'compaction.title': '上下文压缩',
      'compaction.status.in_progress': '正在压缩…',
      'compaction.status.completed': '已压缩',
      'compaction.status.failed': '压缩失败',
      'compaction.status.cancelled': '压缩已取消',
      'compaction.summary': '摘要',
      'compaction.truncated': '摘要已按显示上限截断。',
      'compaction.mediaOmitted': '摘要中的非文本内容已省略。',
      'compaction.closed.disconnected': '连接在此次压缩完成前结束。',
      'compaction.closed.agent-exited': 'agent 在此次压缩完成前退出。',
      'error.generic': '操作失败：{message}',
      'error.unreachable': '无法访问聊天服务，请确认插件处于启用状态。',
      'error.request': '请求失败：{message}',
      'error.session-changed': '会话或工作区已切换，消息未发送。',
      'error.send-fence-stale': '当前页面与会话状态不一致，请刷新后再发送。',
      'error.send-limit': '当前连接已达到可接受的发送条数上限，请续接或重新连接后继续发送。',
      'error.request-conflict': '该请求标识已用于另一条消息，请先查看会话再发送。',
      'error.possibly-sent': '连接中断，无法确认此消息是否已送达。请先查阅会话再重试；未改动时重试会复用同一请求标识，不会重复发送。',
      'error.send-uncertain': '会话已重新连接，此消息可能已经送达，因此未自动重发。请先撤销并核对内容后再发送。',
      'error.real-disabled': '插件配置里真实连接未启用。',
      'error.real-command-missing': '真实连接需要在插件配置里填写命令。',
      'error.already-connected': '已有会话在运行。',
      'error.disposed': '该插件实例已不再活动。',
      'error.not-connected': '请先启动会话。',
      'error.busy': 'Antigravity 正忙。请等待本轮结束，或先退出其他 Antigravity 客户端。',
      'error.process-check-unavailable': '真实模式需要能够检查其他 Antigravity 进程的 Linux 宿主。',
      'error.queue-full': '已有一条排队消息，请等待自动发送，或直接编辑。',
      'error.queue-held': '已有一条未发送消息，可直接编辑、立即发送，或取回。',
      'error.queue-busy': '请等待当前操作完成后再排队。',
      'error.queue-stale': '连接状态未更新，请等待恢复后再排队。',
      'error.queue-cancelling': '本轮已经在取消中。',
      'error.attach-reading': '附件还在读取中。',
      'error.attachment-unavailable': '当前无法添加附件。',
      'error.attachment-busy': '请等待当前操作完成后再添加附件。',
      'error.attachment-truncated': '附件数量已满，部分文件未添加。',
      'error.attachment-session-changed': '会话或工作区已切换，附件未添加。',
      'error.drop-outside': '请将文件拖到输入框以添加附件。',
      'error.queue-turn': '无法确认当前回合，消息未加入队列。',
      'error.empty-message': '请输入消息或添加附件。',
      'error.attachment-invalid': '该附件无法读取。',
      'error.attachment-too-large': '该附件超过配置的大小上限。',
      'error.attachment-image-unsupported': '该 agent 不接受图片附件。',
      'error.attachment-embed-unsupported': '该 agent 不接受内嵌文件附件。',
      'error.attachment-count': '单条消息的附件过多。',
      'error.attachment-restored-overflow': '恢复后附件超过单条消息上限，请移除一些再发送。',
      'error.permission-missing': '当前没有等待中的权限请求。',
      'error.permission-stale': '这项请求已不再等待答复，请查看当前卡片后再选择。',
      'error.permission-unknown': 'agent 没有提供该选项。',
      'error.agent-exited': 'agent 进程已停止。',
      'error.connect-failed': '无法连接到 agent。',
      'error.auth-required': '需要认证。请先在侧栏之外通过 agy 完成登录，再重试。',
      'error.auth-methods': '{hint}Agent 报告的认证方式：{methods}',
      'error.auth-more': '{methods}，另有 {count} 种方式',
      'error.timeout': 'agent 未在限定时间内响应。',
      'error.spawn-failed': '无法启动 agent 程序。',
      'error.config-invalid': '插件配置不可用。',
      'error.invalid-request': '请求被拒绝。',
      'error.request-too-large': '请求内容过大。',
      'error.internal': '聊天服务出错。',
      'error.idle': 'agent 当前没有在回答。',
      'project.label': '项目',
      'project.choose': '项目与保存的对话',
      'project.chooseWithAdditional': '项目、附加工作区与保存的对话',
      'project.additional': '附加工作区',
      'project.additionalCount': '+{count} 个工作区',
      'project.additionalOne': '+1 个工作区',
      'project.additionalHelp': '可为新会话选择最多八个已注册的工作区。',
      'error.additional-directories-invalid': '请选择主项目之外互不重复的已注册工作区。',
      'error.additional-directories-unsupported': '当前 Agent 未确认支持所选附加工作区。',
      'error.additional-directories-changed': '附加工作区列表已变化，请打开原生会话列表重新确认。',
      'project.connected': '已连接文件夹',
      'project.defaultSuffix': '（默认）',
      'config.model': '模型',
      'config.thought_level': '推理等级',
      'menu.open': '命令',
      'menu.title': '命令菜单',
      'menu.search': '搜索命令…',
      'menu.searchChoices': '搜索选项…',
      'menu.searchAria': '筛选此列表',
      'menu.groupCommands': 'agent 命令',
      'menu.groupOptions': '会话选项',
      'menu.empty': '没有匹配的命令或选项。',
      'menu.none': 'agent 尚未公布任何命令或会话选项。',
      'menu.needsSession': '启动会话后即可看到 agent 公布的命令与选项。',
      'menu.connecting': '正在等待 agent 公布命令…',
      'menu.back': '返回',
      'menu.close': '关闭命令菜单',
      'menu.current': '当前',
      'menu.choose': '选择{label}',
      'menu.busy': 'agent 空闲时可用',
      'menu.busyNote': 'agent 正在运行，所选变更将在本轮对话结束后自动切换。',
      'menu.pendingSwitch': '本轮对话结束后自动切换',
      'menu.pendingTag': '待切换',
      'error.config-option-unknown': 'agent 未提供该选项。',
      'error.config-value-unknown': 'agent 未提供该取值。',
      'error.config-option-invalid': 'agent 拒绝了该选项变更。',
      'error.option-invalid': 'agent 未提供该取值。',
      'error.option-failed': 'agent 无法应用该选项。',
      'error.resume-options-changed': '部分设置未能恢复，请核对当前设置后再发送。',
      'resumeOptions.model': '模型',
      'resumeOptions.mode': '权限档位',
      'resumeOptions.unreported': '未报告',
      'resumeOptions.send': '按当前设置发送',
      'resumeOptions.review': '消息未发送。你可以在下方调整设置，或确认按当前设置发送。',
      'resumeOptions.change': '{option}：原为 {previous}，当前为 {current}',
      'error.project-invalid': '请选择列表中的项目文件夹。',
      'error.project-unavailable': '该项目文件夹不可用。',
      'error.sessions-failed': '无法读取已保存的会话。',
      'error.sessions-unsupported': '该 agent 不支持列出已保存的会话。',
      'error.list-unsupported': '该 agent 不支持列出已保存的会话。',
      'error.resume-invalid': '聊天服务没有返回可用的会话状态。',
      'error.resume-failed': '无法继续该已保存的会话。',
      'error.resume-unsupported': '该 agent 不支持继续已保存的会话。',
      'error.session-unknown': 'agent 已不再认识该会话。',
      'error.session-not-found': 'agent 已不再认识该会话。',
      'error.session-unavailable': '该会话已不可用，请重新连接',
      'error.session-invalid': 'agent 没有返回可用的会话状态。',
      'error.session-mismatch': 'agent 继续了另一个会话，而不是所选会话。',
      'error.fork-unsupported': '该 agent 不支持创建会话分支。',
      'error.fork-multi-root-unsupported': '暂不支持对多工作区会话创建分支。',
      'error.fork-invalid': 'agent 没有返回可用的分支会话。',
      'error.fork-failed': '无法创建会话分支。',
      'history.project': '项目：{name}',
      'history.otherClient': '继续聊天会启动 agy；请先关闭其他客户端中的同一会话。',
      'more.open': '更多',
      'more.close': '关闭更多菜单',
      'history.resuming': '正在启动 agy…',
      'history.close': '关闭历史列表',
      'history.retry': '重试',
      'history.untitled': '未命名会话',
      'history.updated': '更新于 {time}',
      'history.local.open': '历史记录',
      'history.local.title': '历史记录',
      'history.local.note': '仅列出 DSH 保存的对话',
      'history.local.loading': '正在载入已保存历史…',
      'history.local.empty': '该项目还没有在 DSH 中保存的对话记录。',
      'history.local.unavailable': '当前版本不提供已保存历史。',
      'history.local.busy': '正在打开已保存历史…',
      'history.local.truncated': '仅显示最近的对话',
      'history.local.messageCount': '{count} 条消息',
      'history.local.openNamed': '打开已保存对话 {title}',
      'history.local.delete': '删除本地记录',
      'history.local.deleteConfirm': '确认删除',
      'history.local.deleteNamed': '删除已保存对话 {title}',
      'history.local.deleteConfirmNamed': '确认删除已保存对话 {title}',
      'history.local.search': '搜索对话内容',
      'history.local.clear': '清除搜索',
      'history.local.noResults': '没有匹配的对话。',
      'history.local.searchTruncated': '仅显示已扫描对话的匹配；更早的正文尚未搜索。',
      'history.local.count': '{count} 条对话',
      'history.local.matches': '匹配 {count} / {total} 条对话',
      'history.local.view': '查看',
      'history.local.cancelDelete': '取消',
      'history.local.deleteNote': '删除「{title}」的 DSH 本地记录？不会删除 agy 中的会话。',
      'history.local.deleting': '正在删除…',
      'history.local.deleted': '已删除「{title}」的本地记录。',
      'history.viewing': '只读历史记录',
      'history.closePreview': '关闭历史预览',
      'history.closeView': '返回列表',
      'history.continueView': '继续聊天',
      'history.continueUnavailable': '此会话无法继续。',
      'history.continueLive': '请先结束当前会话，再继续其他会话。',
      'history.continueReplaces': '结束 {current} 的当前会话，并继续此历史会话？',
      'history.confirmContinue': '结束并继续',
      'history.viewingEmpty': '该已保存对话没有消息。',
      'placeholder.viewing': '历史记录为只读',
      'error.history-invalid': '无法读取已保存历史。',
      'error.history-unavailable': '当前版本不提供已保存历史。',
      'error.history-failed': '已保存历史请求失败。',
      'error.history-not-found': '该已保存对话已不存在。',
      'resumed.note': '已续接原会话',
      'resumed.title': '已继续：{title}',
      'stats.turns': '{turns} 轮',
      'stats.turnsTools': '{turns} 轮 {tools} 工具',
      'stats.tokCount': '{count} tok',
      'stats.cacheHit': '缓存命中 {percent}%',
      'stats.activity.title': '会话活动',
      'stats.activity.turns': '已完成轮次',
      'stats.activity.tools': '工具调用',
      'stats.activity.duration': '累计耗时',
      'stats.activity.output': '输出 token',
      'stats.usage.title': 'Token 用量',
      'stats.usage.cacheHit': '缓存命中',
      'stats.usage.input': '输入',
      'stats.usage.cacheRead': '缓存读取',
      'stats.usage.cacheWrite': '缓存写入',
      'stats.usage.thought': '思考',
      'stats.usage.output': '输出',
      'stats.context.headline': '上下文已用 {percent}%',
      'stats.context.cost': '估算费用',
      'settings.title': 'Antigravity 连接',
      'settings.openFromChat': '插件设置',
      'settings.readOnly': '当前配置为只读。',
      'settings.loading': '正在读取当前设置…',
      'settings.loadError': '无法读取当前设置。',
      'settings.retry': '重试',
      'settings.reload': '重新读取',
      'settings.realUnavailable': 'CLI 会话仅支持 Linux 宿主。',
      'settings.command': 'Antigravity CLI 路径',
      'settings.commandPlaceholder': '绝对路径，留空则自动查找',
      'settings.limits': '会话限制',
      'settings.updates': 'CLI 更新',
      'settings.updateSavePath': '请先启用 CLI 并保存绝对路径。',
      'settings.updateUnsavedPath': '请先保存新的 CLI 路径。',
      'settings.discover': '检查路径',
      'settings.discovering': '检查中…',
      'settings.candidateFound': '已找到文件：{path}',
      'settings.candidateSource': '来源：{source}',
      'settings.candidateNoneSearch': '未找到 agy。请在 DSH 宿主安装后重试。',
      'settings.candidateNoneAt': '在 {path} 没有找到 agy 可执行文件。文件必须存在，且名为 agy（Windows 上为 agy.exe）。',
      'settings.source.configured': '你输入的路径',
      'settings.source.default': '默认安装位置',
      'settings.source.path': 'PATH',
      'settings.useCandidate': '使用该路径',
      'settings.idleTimeout': '空闲超时自动停止agy cli进程 （分钟）',
      'settings.idleTimeoutHint': '0 表示不超时。',
      'settings.maxAttachment': '单个附件上限（MB）',
      'settings.save': '保存设置',
      'settings.saveAndEnable': '保存并启用 CLI',
      'settings.saving': '正在保存…',
      'settings.saved': '已保存。',
      'settings.savedRefetchFailed': '已保存。请刷新页面以确认新设置。',
      'settings.noChanges': '没有需要保存的更改。',
      'settings.reloadConfirm': '未保存的更改将丢失。仍要重新读取吗？',
      'settings.reloadDiscard': '放弃并重新读取',
      'settings.keepEditing': '继续编辑',
      'settings.docsLink': '官方安装指南',
      'settings.error.generic': '设置请求失败。',
      'settings.error.withMessage': '设置请求失败：{message}',
      'settings.error.busy': '插件正在执行其他设置操作，请等待完成后再保存。',
      'settings.error.session-active': '请先从“更多”→“结束会话”结束活动会话，等待 Antigravity 退出后再保存。',
      'settings.error.not-writable': '当前配置不允许在这里保存插件设置。',
      'settings.error.platform-unsupported': '当前宿主不支持真实会话。',
      'settings.error.command-not-found': '该路径下没有找到可执行文件。',
      'settings.error.cli-not-found-blank': '在默认安装位置或 PATH 中没有找到 agy。请先在 DSH 宿主上安装官方 CLI，运行一次 agy 完成登录，然后重新保存。',
      'settings.error.cli-not-found-at': '在 {path} 没有找到 agy 可执行文件。文件必须存在，且名为 agy（Windows 上为 agy.exe）。',
      'settings.error.command-not-absolute': '请填写 Antigravity CLI 的绝对路径。',
      'settings.error.invalid-number': '请输入有效的空闲超时和附件上限。',
      'settings.error.idle-timeout-out-of-range': '请输入 0，或约 0.000833333 到 1440 分钟。',
      'settings.error.attachment-size-out-of-range': '请输入 0.000001 到 4.194304 MB。',
      'settings.error.invalid-value': '其中一项设置的值无效。',
      'settings.error.save-failed': '设置保存失败。',
    }

    /**
     * Fill `{name}` placeholders.
     * @param {string} template - localized template.
     * @param {Record<string, unknown>} [params] - placeholder values.
     * @returns {string} filled text.
     */
    function format(template, params) {
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
      ))
    }

    /**
     * Fallback translator used only when the locale service is unavailable.
     * @param {string} key - dictionary key.
     * @param {Record<string, unknown>} [params] - placeholder values.
     * @returns {string} English text or the key itself.
     */
    function fallbackTranslate(key, params) {
      const template = Object.prototype.hasOwnProperty.call(EN, key) ? EN[key] : key
      return format(template, params)
    }

    /**
     * HTTP GET of the current chat view, optionally waiting past a known cursor.
     * @param {string | null} [cursor] - cursor from the last accepted state response.
     * @param {AbortSignal} [signal] - cancellation for background polling.
     * @returns {Promise<{ok: boolean, value?: object, cursor?: string, error?: {code: string, message: string}}>} outcome.
     */
    async function readState(cursor = null, signal) {
      try {
        const suffix = cursor === null ? '' : `?since=${encodeURIComponent(cursor)}`
        const response = await fetch(`${API}/state${suffix}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
          signal,
        })
        if (!response.ok) return { ok: false, error: { code: 'unreachable', message: `HTTP ${response.status}` } }
        const body = await response.json()
        if (body !== null && typeof body === 'object' && body.ok === true && body.value !== null && typeof body.value === 'object') {
          return { ok: true, value: body.value, cursor: typeof body.cursor === 'string' ? body.cursor : undefined }
        }
        return { ok: false, error: { code: 'internal', message: 'the chat service answered without a view' } }
      } catch (error) {
        return { ok: false, error: { code: 'unreachable', message: String(error && error.message ? error.message : error) } }
      }
    }

    /**
     * Read the read-only runtime diagnostics view.
     * @returns {Promise<{ok: boolean, value?: object, error?: {code: string, message: string}}>} outcome.
     */
    async function readDiagnostics() {
      try {
        const response = await fetch(`${API}/diagnostics`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
        })
        if (!response.ok) return { ok: false, error: { code: 'diagnostics-unreachable', message: `HTTP ${response.status}` } }
        const body = await response.json()
        if (body !== null && typeof body === 'object' && body.ok === true && typeof body.value === 'object') {
          return { ok: true, value: body.value }
        }
        return { ok: false, error: { code: 'diagnostics-invalid', message: 'the runtime view was not usable' } }
      } catch (error) {
        return { ok: false, error: { code: 'diagnostics-unreachable', message: String(error && error.message ? error.message : error) } }
      }
    }

    /**
     * Fold one settings route answer into the `{ok, value}` / `{ok, error}` shape.
     * @param {Response} response - fetch response whose body may carry the plugin's envelope.
     * @returns {Promise<{ok: boolean, value?: object, error?: {code: string, message: string}}>} outcome.
     */
    async function settingsEnvelope(response) {
      let body = null
      try {
        body = await response.json()
      } catch {
        // A non-JSON answer is reported through the status below.
      }
      if (body !== null && typeof body === 'object' && body.ok === true
        && typeof body.value === 'object' && body.value !== null) {
        return { ok: true, value: body.value }
      }
      const error = body !== null && typeof body === 'object'
        && typeof body.error === 'object' && body.error !== null ? body.error : null
      return {
        ok: false,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'settings-failed',
          message: typeof error?.message === 'string' && error.message !== ''
            ? error.message
            : `HTTP ${response.status}`,
        },
      }
    }

    /**
     * Read the connection settings the Host stores for this bundle.
     * @returns {Promise<{ok: boolean, value?: object, error?: {code: string, message: string}}>} outcome.
     */
    async function readSettings() {
      try {
        const response = await fetch(`${API}/settings`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
        })
        return await settingsEnvelope(response)
      } catch (error) {
        return { ok: false, error: { code: 'settings-unreachable', message: String(error && error.message ? error.message : error) } }
      }
    }

    /**
     * Ask the Host to inspect one command candidate on its own filesystem.
     * Nothing is launched or installed; the answer only names a resolved path.
     * @param {string} command - command name or path the person typed.
     * @returns {Promise<{ok: boolean, value?: object, error?: {code: string, message: string}}>} outcome.
     */
    async function discoverSettingsCommand(command) {
      try {
        const response = await fetch(`${API}/settings/discover`, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
          body: JSON.stringify({ command }),
        })
        return await settingsEnvelope(response)
      } catch (error) {
        return { ok: false, error: { code: 'settings-unreachable', message: String(error && error.message ? error.message : error) } }
      }
    }

    /**
     * Save the connection settings through the Host's explicit save route.
     * @param {{mode: 'offline' | 'real', command: string | null, idleTimeoutMs: number, maxAttachmentBytes: number}} value - complete settings to store.
     * @returns {Promise<{ok: boolean, value?: object, error?: {code: string, message: string}}>} outcome.
     */
    async function saveSettings(value) {
      try {
        const response = await fetch(`${API}/settings`, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
          body: JSON.stringify(value),
        })
        return await settingsEnvelope(response)
      } catch (error) {
        return { ok: false, error: { code: 'settings-unreachable', message: String(error && error.message ? error.message : error) } }
      }
    }

    /**
     * Wait one short interval while a restarted Host route comes back.
     * @param {number} ms - delay in milliseconds.
     * @returns {Promise<void>} resolves after the delay.
     */
    function waitForRoute(ms) {
      return new Promise(resolve => setTimeout(resolve, ms))
    }

    /**
     * Re-read settings after an ordinary profile edit restarts the plugin.
     * The route can answer 404 for a moment between the write and the new
     * `apply`, so retry a few times before giving up; the saved value stays on
     * screen in the meantime.
     * @returns {Promise<{ok: boolean, value?: object, error?: {code: string, message: string}}>} outcome.
     */
    async function readSettingsAfterRestart() {
      let last = null
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (attempt > 0) await waitForRoute(250 * 2 ** (attempt - 1))
        last = await readSettings()
        if (last.ok) return last
      }
      return last ?? { ok: false, error: { code: 'settings-unreachable', message: 'the settings route did not answer' } }
    }

    /**
     * Read the plan-quota snapshot from the Host.
     *
     * Quota reads are manual. The request asks for a refresh; the Host still
     * applies its process guard and cooldown. A failure can carry the last
     * good snapshot so the panel can show the numbers alongside the reason.
     * @returns {Promise<{ok: boolean, value?: object, error?: {code: string, message: string}}>} outcome.
     */
    async function readUsage() {
      try {
        const response = await fetch(`${API}/usage?refresh=1`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
        })
        let body = null
        try {
          body = await response.json()
        } catch {
          body = null
        }
        if (body !== null && typeof body === 'object') {
          if (body.ok === true && typeof body.value === 'object' && body.value !== null) {
            return { ok: true, value: body.value }
          }
          const error = body.error
          const failure = {
            code: error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'usage-failed',
            message: error !== null && typeof error === 'object' && typeof error.message === 'string'
              ? error.message
              : `HTTP ${response.status}`,
          }
          if (typeof body.value === 'object' && body.value !== null) {
            return { ok: false, value: body.value, error: failure }
          }
          return { ok: false, error: failure }
        }
        return { ok: false, error: { code: 'usage-unreachable', message: `HTTP ${response.status}` } }
      } catch (error) {
        return { ok: false, error: { code: 'usage-unreachable', message: String(error && error.message ? error.message : error) } }
      }
    }

    /**
     * HTTP POST one chat action.
     * @param {string} path - route suffix below API.
     * @param {object} [body] - JSON body.
     * @returns {Promise<{ok: boolean, value?: object, error?: {code: string, message: string}}>} outcome.
     */
    async function postAction(path, body) {
      try {
        const response = await fetch(`${API}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body === undefined ? {} : body),
        })
        let parsed = null
        try {
          parsed = await response.json()
        } catch {
          parsed = null
        }
        if (parsed !== null && typeof parsed === 'object') {
          if (parsed.ok === true) return { ok: true, value: parsed.value }
          const error = parsed.error
          return {
            ok: false,
            error: {
              code: error && typeof error.code === 'string' ? error.code : 'internal',
              message: error && typeof error.message === 'string' ? error.message : `HTTP ${response.status}`,
              ...(error?.code === 'auth-required' ? { authMethods: error.authMethods } : {}),
            },
          }
        }
        return { ok: false, error: { code: 'internal', message: `HTTP ${response.status}` } }
      } catch (error) {
        return { ok: false, error: { code: 'unreachable', message: String(error && error.message ? error.message : error) } }
      }
    }

    /**
     * Base64-encode bytes without exceeding the argument limit of `apply`.
     * @param {Uint8Array} bytes - payload.
     * @returns {string} base64 text.
     */
    function toBase64(bytes) {
      let binary = ''
      const chunk = 0x8000
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk))
      }
      return btoa(binary)
    }

    /**
     * Resolve one error code through the dictionary.
     * @param {(key: string, params?: object) => string} t - translator.
     * @param {{code: string, message?: string} | null} error - error to present.
     * @returns {string} localized text.
     */
    function errorText(t, error) {
      if (error === null || error === undefined) return ''
      const key = `error.${error.code}`
      const localized = t(key)
      if (error.code === 'auth-required' && Array.isArray(error.authMethods)) {
        const names = error.authMethods.slice(0, 8).filter(name => typeof name === 'string' && name.trim() !== '')
        if (names.length > 0) {
          const sample = names.slice(0, 3).map(name => name.slice(0, 80)).join(', ')
          const methods = names.length > 3 ? t('error.auth-more', { methods: sample, count: names.length - 3 }) : sample
          return t('error.auth-methods', { hint: localized, methods })
        }
      }
      if (localized !== key) return localized
      return t('error.generic', { message: error.message === undefined ? error.code : error.message })
    }

    // #region inline-links
    /** Trailing sentence/wrapper punctuation stripped from autolinked URLs. */
    const INLINE_LINK_TRAIL_RE = /[.,;:!?\]\}。，；：！？）】]/

    /**
     * Validate an `http(s)` URL before turning plain text into a clickable link.
     * Rejects embedded credentials and control characters.
     * @param {unknown} value - candidate URL string.
     * @returns {string | null} normalized URL, or null when unsafe/invalid.
     */
    function safeInlineHref(value) {
      if (typeof value !== 'string') return null
      const trimmed = value.trim()
      if (trimmed === '' || /[\u0000-\u0020\u007f]/.test(trimmed)) return null
      let parsed
      try {
        parsed = new URL(trimmed)
      } catch {
        return null
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
      if (parsed.username !== '' || parsed.password !== '') return null
      return parsed.href
    }

    /**
     * Convert plain-text `http(s)://` URLs inside error or notice messages into
     * safe external links, leaving everything else as literal text.
     * @param {unknown} value - plain text from the Host or agent.
     * @param {(type: string, props: object, ...children: unknown[]) => unknown} [createEl] - React element factory.
     * @returns {unknown} plain string when no link matched, or React children array.
     */
    function linkifyText(value, createEl = h) {
      const text = typeof value === 'string' ? value : String(value ?? '')
      const lower = text.toLowerCase()
      if (!lower.includes('http://') && !lower.includes('https://')) return text
      const pattern = /https?:\/\/[^\s<>"'\x60]+/gi
      const parts = []
      let cursor = 0
      let linkIndex = 0
      for (const match of text.matchAll(pattern)) {
        const index = match.index ?? 0
        let urlText = match[0]
        let trailing = ''
        while (urlText.length > 0) {
          const last = urlText[urlText.length - 1]
          if (INLINE_LINK_TRAIL_RE.test(last)) {
            trailing = last + trailing
            urlText = urlText.slice(0, -1)
            continue
          }
          if (last === ')') {
            const opens = (urlText.match(/\(/g) ?? []).length
            const closes = (urlText.match(/\)/g) ?? []).length
            if (closes > opens) {
              trailing = last + trailing
              urlText = urlText.slice(0, -1)
              continue
            }
          }
          break
        }
        const href = safeInlineHref(urlText)
        if (href === null) continue
        if (index > cursor) parts.push(text.slice(cursor, index))
        parts.push(createEl('a', {
          key: `link-${linkIndex++}`,
          className: 'dsh-agchat-inline-link',
          href,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, urlText))
        if (trailing !== '') parts.push(trailing)
        cursor = index + match[0].length
      }
      if (parts.length === 0) return text
      if (cursor < text.length) parts.push(text.slice(cursor))
      return parts
    }
    // #endregion inline-links

    // #region auto-review
    const AUTO_REVIEW_MODES = new Set(['default', 'accept-edits', 'auto', 'plan'])
    const AUTO_REVIEW_TRIGGERS = new Set([
      'effective_grant',
      'default_grant',
      'cross_project_isolation',
      'secure_mode',
      'default_fallback',
      'force_ask_hook',
    ])

    /**
     * Format Antigravity's normalized `autoReview` payload for display.
     *
     * Known modes and trigger keys are localized; unfamiliar upstream values
     * remain readable as literal text rather than dropping or guessing.
     * @param {unknown} review - normalized `autoReview` object.
     * @param {(key: string, params?: object) => string} t - translator.
     * @returns {{decision: string, badge: string, triggerText: string | null, detail: string | null} | null} display descriptor.
     */
    function formatAutoReview(review, t) {
      if (typeof review !== 'object' || review === null || typeof review.decision !== 'string' || review.decision === '') {
        return null
      }
      const modeKey = typeof review.mode === 'string' && review.mode !== '' ? review.mode : null
      const modeLabel = modeKey === null
        ? null
        : (AUTO_REVIEW_MODES.has(modeKey) ? t(`permission.mode.${modeKey}`) : modeKey)
      let badge
      if (review.decision === 'approved') {
        badge = modeLabel === null ? t('autoReview.approved') : t('autoReview.approvedMode', { mode: modeLabel })
      } else if (review.decision === 'escalated') {
        badge = modeLabel === null ? t('autoReview.escalated') : t('autoReview.escalatedMode', { mode: modeLabel })
      } else {
        badge = modeLabel === null ? review.decision : `${review.decision} (${modeLabel})`
      }
      const rawTrigger = review.trigger
      const type = typeof rawTrigger?.type === 'string' && rawTrigger.type !== '' ? rawTrigger.type : null
      const triggerText = type === null
        ? null
        : (AUTO_REVIEW_TRIGGERS.has(type) ? t(`autoReview.trigger.${type}`) : type)
      const detail = typeof rawTrigger?.detail === 'string' && rawTrigger.detail !== '' ? rawTrigger.detail : null
      return { decision: review.decision, badge, triggerText, detail }
    }

    /** Render the shared autoReview badge + trigger row for tool rows and permission cards. */
    function renderAutoReview(review, t, createEl = h) {
      const info = formatAutoReview(review, t)
      if (info === null) return null
      const tone = info.decision === 'approved' || info.decision === 'escalated' ? info.decision : 'neutral'
      return createEl('div', { className: 'dsh-agchat-autoreview', 'data-decision': tone },
        createEl('span', { className: 'dsh-agchat-autoreview-badge' }, info.badge),
        info.triggerText === null ? null : createEl('span', { className: 'dsh-agchat-autoreview-trigger' }, info.triggerText),
        info.detail === null ? null : createEl('code', { className: 'dsh-agchat-autoreview-detail' }, info.detail))
    }
    // #endregion auto-review

    /**
     * Resolve one transcript notice key.
     * @param {(key: string, params?: object) => string} t - translator.
     * @param {string} text - notice key stored by the Host.
     * @returns {string} localized text.
     */
    function noticeText(t, text) {
      const key = `notice.${text}`
      const localized = t(key)
      return localized === key ? text : localized
    }

    /**
     * Last segment of a reported directory path, for a compact label.
     * @param {string} path - reported absolute path.
     * @returns {string} its final segment, or the path itself.
     */
    function baseName(path) {
      const trimmed = path.replace(/[\\/]+$/, '')
      const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
      const name = index >= 0 ? trimmed.slice(index + 1) : trimmed
      return name === '' ? path : name
    }

    /**
     * Normalize the Host's advertised project list.
     * @param {unknown} raw - `projects` from the state view.
     * @returns {Array<{path: string, name: string}>} usable projects in Host order.
     */
    function normalizeProjects(raw) {
      if (!Array.isArray(raw)) return []
      const seen = new Set()
      const projects = []
      for (const entry of raw) {
        if (typeof entry !== 'object' || entry === null) continue
        if (typeof entry.path !== 'string' || entry.path === '') continue
        if (seen.has(entry.path)) continue
        seen.add(entry.path)
        projects.push({
          path: entry.path,
          name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name : entry.path,
        })
      }
      return projects
    }

    /**
     * Normalize the DSH-side saved-history list.
     *
     * The store owns the records; this function only drops malformed rows and
     * keeps the fields the panel shows. It never invents a conversation.
     * @param {unknown} value - HTTP value from `POST /history`.
     * @returns {{conversations: Array<{id: string, title: string, updatedAt: unknown, messageCount: number, nativeSessionId: string | null, hasNative: boolean}>, truncated: boolean} | null} usable list, or null.
     */
    function normalizeLocalHistory(value) {
      if (typeof value !== 'object' || value === null) return null
      if (!Array.isArray(value.conversations)) return null
      const seen = new Set()
      const conversations = []
      for (const entry of value.conversations) {
        if (typeof entry !== 'object' || entry === null) continue
        if (typeof entry.id !== 'string' || entry.id.trim() === '' || seen.has(entry.id)) continue
        seen.add(entry.id)
        const title = typeof entry.title === 'string' ? entry.title.trim() : ''
        const messageCount = typeof entry.messageCount === 'number' && Number.isFinite(entry.messageCount)
          ? Math.max(0, Math.floor(entry.messageCount))
          : 0
        const nativeSessionId = typeof entry.nativeSessionId === 'string' && entry.nativeSessionId !== ''
          ? entry.nativeSessionId
          : null
        conversations.push({
          id: entry.id,
          title,
          updatedAt: entry.updatedAt === undefined ? null : entry.updatedAt,
          messageCount,
          nativeSessionId,
          // The documented listing uses `hasNative`; the store also exposes the
          // native id, so either shape marks a conversation as native.
          hasNative: entry.hasNative === true || nativeSessionId !== null,
        })
      }
      const total = typeof value.total === 'number' && Number.isFinite(value.total) && value.total >= 0
        ? Math.floor(value.total)
        : conversations.length
      return {
        conversations,
        truncated: value.truncated === true,
        total,
        searchTruncated: value.searchTruncated === true,
      }
    }

    /**
     * Normalize the handoff command reply.
     *
     * The command is the only required value; the page never runs it itself,
     * it only shows and copies the exact string the Host returned.
     * @param {unknown} value - HTTP value from `POST /handoff`.
     * @returns {{command: string, cwd: string, sessionId: string, project: string} | null} usable handoff, or null.
     */
    function normalizeHandoff(value) {
      if (typeof value !== 'object' || value === null) return null
      if (typeof value.command !== 'string' || value.command.trim() === '') return null
      return {
        command: value.command,
        cwd: typeof value.cwd === 'string' ? value.cwd : '',
        sessionId: typeof value.sessionId === 'string' ? value.sessionId : '',
        project: typeof value.project === 'string' ? value.project : '',
      }
    }

    /**
     * Whether an error means the Host has no such route.
     *
     * `postAction` reports a non-JSON 404 as `internal` with an `HTTP 404`
     * message; a future Host may use a stable code instead, so both are read.
     * The local-history panel then explains that the feature is unavailable
     * instead of presenting an opaque request failure.
     * @param {{code?: string, message?: string} | null} error - reported error.
     * @returns {boolean} true when the route is missing.
     */
    function isMissingRouteError(error) {
      if (typeof error !== 'object' || error === null) return false
      if (error.code === 'not-found' || error.code === 'unknown-route' || error.code === 'route-missing') return true
      if (error.code === 'history-unavailable' || error.code === 'unsupported') return true
      return typeof error.message === 'string' && /\b404\b/.test(error.message)
    }

    /**
     * Whether a reply already is a chat view.
     *
     * `/history/open` is documented to answer with the same snapshot `/state`
     * returns; an earlier Host implementation answered with the raw stored
     * record instead. The page prefers a snapshot-shaped reply and otherwise
     * reads `/state`, so either Host contract shows the read-only view.
     * @param {unknown} value - reply value.
     * @returns {boolean} true when it carries a chat view.
     */
    function isChatView(value) {
      return typeof value === 'object' && value !== null
        && (typeof value.phase === 'string' || Array.isArray(value.transcript) || 'viewingHistory' in value)
    }

    // #region composer-queue

    /**
     * Decide what the queued draft may do against one live snapshot.
     *
     * A queued message is one slot, bound to the native session, workspace and
     * the turn that was streaming when it was written. It may send only after
     * that exact turn is the newest agent turn and finished with `end_turn`.
     * Every other shape waits (the turn is still running, the page is busy or
     * stale) or is held (session changed, turn cancelled/failed/capped, or a
     * newer turn exists). Held messages are never retried automatically.
     * @param {{queued: object | null, phase: string, sessionId: string, directory: string, transcript: Array<object>, pending: boolean, permission: boolean, pollError: boolean, viewing: boolean, historyViewBusy: boolean}} input - one page snapshot plus the slot.
     * @returns {{action: 'none' | 'wait' | 'hold' | 'send', reason?: string}} decision.
     */
    function queueAutoDecision(input) {
      const queued = input.queued
      if (queued === null || typeof queued !== 'object' || queued.status !== 'queued') return { action: 'none' }
      // An open read-only view is a deliberate context switch: hold before
      // reading the transcript, so closing it later cannot fire this message.
      if (input.viewing === true) return { action: 'hold', reason: 'history' }
      const phase = typeof input.phase === 'string' ? input.phase : 'idle'
      if (phase === 'idle' || phase === 'error' || phase === 'connecting') {
        return { action: 'hold', reason: 'disconnected' }
      }
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
      const directory = typeof input.directory === 'string' ? input.directory : ''
      if (sessionId !== queued.sessionId || directory !== queued.directory) {
        return { action: 'hold', reason: 'session-changed' }
      }
      if (typeof queued.turnId !== 'string' || queued.turnId === '' || typeof queued.turnAt !== 'number') {
        return { action: 'hold', reason: 'turn-changed' }
      }
      const transcript = Array.isArray(input.transcript) ? input.transcript : []
      const turn = transcript.find(entry => entry !== null && typeof entry === 'object'
        && entry.kind === 'agent' && entry.id === queued.turnId)
      if (turn === undefined) return { action: 'hold', reason: 'turn-changed' }
      // The id alone is not enough: a Host reload may regenerate entry seeds,
      // so the exact turn start time must still match.
      if (turn.at !== queued.turnAt) return { action: 'hold', reason: 'turn-changed' }
      if (turn.streaming === true) return { action: 'wait' }
      if (turn.stopReason === 'cancelled') return { action: 'hold', reason: 'cancelled' }
      if (turn.stopReason === 'error') return { action: 'hold', reason: 'error' }
      if (turn.stopReason !== 'end_turn') return { action: 'hold', reason: 'turn-changed' }
      // The queued turn must still be the newest agent turn: a newer turn means
      // this page (or another tab) already sent something after it.
      let lastAgent = null
      for (let index = transcript.length - 1; index >= 0; index -= 1) {
        const entry = transcript[index]
        if (entry !== null && typeof entry === 'object' && entry.kind === 'agent') {
          lastAgent = entry
          break
        }
      }
      if (lastAgent === null || lastAgent.id !== queued.turnId) {
        return { action: 'hold', reason: 'turn-changed' }
      }
      if (phase !== 'ready') return { action: 'wait' }
      if (input.pending === true || input.permission === true || input.elicitation === true || input.pollError === true
        || input.historyViewBusy === true) {
        return { action: 'wait' }
      }
      return { action: 'send' }
    }

    /**
     * Merge an undone queued message back above the current draft.
     * @param {unknown} queuedText - text held by the slot.
     * @param {unknown} draftText - text currently in the composer.
     * @returns {string} the draft with no text lost.
     */
    function mergeQueuedText(queuedText, draftText) {
      const first = typeof queuedText === 'string' ? queuedText : ''
      const second = typeof draftText === 'string' ? draftText : ''
      if (first === '') return second
      if (second === '') return first
      return first.endsWith('\n') ? `${first}${second}` : `${first}\n${second}`
    }

    /**
     * Merge undone queued attachments before the current draft's attachments.
     * @param {unknown} queuedAttachments - attachments held by the slot.
     * @param {unknown} draftAttachments - attachments currently in the composer.
     * @returns {Array<object>} both sets with duplicate keys removed.
     */
    function mergeQueuedAttachments(queuedAttachments, draftAttachments) {
      const first = Array.isArray(queuedAttachments) ? queuedAttachments : []
      const second = Array.isArray(draftAttachments) ? draftAttachments : []
      const seen = new Set()
      const merged = []
      for (const attachment of [...first, ...second]) {
        if (attachment === null || typeof attachment !== 'object') continue
        const key = typeof attachment.key === 'string' ? attachment.key : null
        if (key !== null) {
          if (seen.has(key)) continue
          seen.add(key)
        }
        merged.push(attachment)
      }
      return merged
    }

    /**
     * One-line preview of a queued message, used by its read-only chip.
     * @param {object | null} queued - the queue slot.
     * @param {string} fallback - text for a slot with neither text nor names.
     * @returns {string} bounded preview.
     */
    function queuePreviewText(queued, fallback) {
      if (queued === null || typeof queued !== 'object') return fallback
      const text = typeof queued.text === 'string' ? queued.text.trim().replace(/\s+/g, ' ') : ''
      if (text !== '') return text.length > 160 ? `${text.slice(0, 157)}…` : text
      const attachments = Array.isArray(queued.attachments) ? queued.attachments : []
      const names = attachments.map(attachment => attachment !== null && typeof attachment === 'object'
        && typeof attachment.name === 'string' ? attachment.name : '').filter(name => name !== '')
      return names.length === 0 ? fallback : names.join(', ')
    }

    /**
     * Validate one queued-message edit before it replaces the slot.
     *
     * The editor only changes text, never attachments, so a blank edit stays
     * legal exactly when the slot still carries an attachment. Text is kept as
     * typed; only the emptiness test is normalized.
     * @param {unknown} nextText - text currently in the queue editor.
     * @param {object | null} queued - the slot being edited.
     * @returns {{ok: true, text: string} | {ok: false}} decision.
     */
    function normalizeQueueEdit(nextText, queued) {
      if (typeof nextText !== 'string') return { ok: false }
      const attachments = queued !== null && typeof queued === 'object' && Array.isArray(queued.attachments)
        ? queued.attachments
        : []
      if (nextText.trim() === '' && attachments.length === 0) return { ok: false }
      return { ok: true, text: nextText }
    }

    /**
     * Dictionary key for why a queued message is held.
     * @param {unknown} reason - stable reason code.
     * @returns {string} localization key.
     */
    function queueReasonKey(reason) {
      if (reason === 'cancelled') return 'queue.reason.cancelled'
      if (reason === 'error') return 'queue.reason.error'
      if (reason === 'disconnected') return 'queue.reason.disconnected'
      if (reason === 'session-changed' || reason === 'send-fence-stale') return 'queue.reason.session'
      if (reason === 'send-limit') return 'queue.reason.send-limit'
      if (reason === 'resume-options-changed') return 'error.resume-options-changed'
      if (reason === 'turn-changed') return 'queue.reason.turn'
      if (reason === 'history') return 'queue.reason.history'
      if (reason === 'possibly-sent') return 'queue.reason.possibly-sent'
      if (reason === 'busy') return 'queue.reason.busy'
      if (reason === 'not-connected') return 'queue.reason.disconnected'
      return 'queue.reason.generic'
    }

    /**
     * Turn a send failure into the held slot's reason. A transport failure
     * cannot prove the message was not delivered, so it gets the explicit
     * "may have been sent" wording instead of inviting a blind resend.
     * @param {unknown} code - Host or transport error code.
     * @returns {string} stable held reason.
     */
    function queueFailureReason(code) {
      const value = typeof code === 'string' && code !== '' ? code : 'send-failed'
      if (isAmbiguousSendFailure(value)) return 'possibly-sent'
      return value
    }

    /** Sequence for fallback submission keys when `crypto.randomUUID` is absent. */
    let submissionKeySeed = 0

    /**
     * Stable key that makes one prompt submission idempotent across retries.
     *
     * Every new draft gets a fresh key; the key is only reused while retrying
     * the exact same attempt after an ambiguous transport failure.
     * @returns {string} bounded request key accepted by the Host.
     */
    function newSubmissionKey() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          return `sub-${crypto.randomUUID()}`
        }
      } catch {
        // Fall through to the time/counter key below.
      }
      submissionKeySeed += 1
      return `sub-${Date.now().toString(36)}-${submissionKeySeed.toString(36)}-${Math.random().toString(36).slice(2, 12)}`
    }

    /**
     * Stable fingerprint of one attachment set for retry comparison.
     *
     * Draft attachments carry their own keys; the POST payload carries name,
     * MIME type and data, so both shapes produce a comparable fingerprint.
     * @param {unknown} attachments - draft or payload attachments.
     * @returns {string[]} one fingerprint per attachment.
     */
    function submissionFingerprint(attachments) {
      if (!Array.isArray(attachments)) return []
      return attachments.map(attachment => {
        if (attachment === null || typeof attachment !== 'object') return ''
        return [
          typeof attachment.key === 'string' ? attachment.key : '',
          typeof attachment.name === 'string' ? attachment.name : '',
          typeof attachment.mimeType === 'string' ? attachment.mimeType : '',
          typeof attachment.data === 'string' ? attachment.data.length : -1,
        ].join('\u0000')
      })
    }

    /**
     * Whether a draft is the same submission attempt as a retry candidate.
     *
     * A changed text or attachment set is a new draft and must get a new key;
     * an unchanged draft keeps its key so a user-driven retry cannot prompt the
     * agent twice after the first response was lost.
     * @param {unknown} attempt - remembered attempt, if any.
     * @param {unknown} text - draft text.
     * @param {unknown} attachments - draft attachments.
     * @returns {boolean} true when the key may be reused.
     */
    function sameSubmissionAttempt(attempt, text, attachments) {
      if (attempt === null || typeof attempt !== 'object') return false
      if (attempt.text !== text) return false
      const fingerprints = submissionFingerprint(attachments)
      return Array.isArray(attempt.attachmentKeys) && attempt.attachmentKeys.length === fingerprints.length
        && attempt.attachmentKeys.every((value, index) => value === fingerprints[index])
    }

    /**
     * Whether a send failure leaves delivery unknowable.
     *
     * These are exactly the cases a retry may not automate: the request may
     * have been accepted before the response or connection was lost.
     * @param {unknown} code - Host or transport error code.
     * @returns {boolean} true when the outcome is ambiguous.
     */
    function isAmbiguousSendFailure(code) {
      return code === 'unreachable' || code === 'request' || code === 'internal' || code === 'timeout'
    }

    /** Held reasons that prove the queued message itself never left this page. */
    const DEFINITIVE_QUEUE_REASONS = new Set([
      'turn-changed', 'session-changed', 'send-fence-stale', 'disconnected',
      'history', 'cancelled', 'error', 'busy', 'send-limit', 'not-connected',
      'resume-options-changed',
    ])

    /**
     * Whether a held queued message may already have reached the agent.
     *
     * Only an explicit refusal proves the prompt never left this page. A
     * transport failure, a key conflict or an unrecognized legacy reason stays
     * uncertain and must never be silently rebound to a new key or fence.
     * @param {unknown} reason - held reason on the queue slot.
     * @returns {boolean} true when delivery is uncertain.
     */
    function isUncertainQueueReason(reason) {
      return !DEFINITIVE_QUEUE_REASONS.has(reason)
    }
    // #endregion composer-queue

    // #region draft-store
    /** Per-tab storage key for the plain-text composer draft across page reloads. */
    const DRAFT_TEXT_STORAGE_KEY = 'dsh-agchat-draft-text'
    /** Per-tab storage key for the single queued follow-up message across page reloads. */
    const QUEUED_STORAGE_KEY = 'dsh-agchat-queued-message'
    /** Cap persisted queue JSON so large base64 attachments cannot exhaust sessionStorage. */
    const MAX_PERSISTED_QUEUE_CHARS = 1024 * 1024

    /**
     * Read `window.sessionStorage` safely when running outside a browser or
     * inside a restricted frame.
     * @returns {Storage | null} usable session storage, or null.
     */
    function resolveSessionStorage() {
      try {
        if (typeof window !== 'undefined' && window.sessionStorage !== undefined && window.sessionStorage !== null) {
          return window.sessionStorage
        }
      } catch {
        // Storage access denied; fall back to in-memory persistence only.
      }
      return null
    }

    /**
     * Validate one attachment record read back from sessionStorage.
     * @param {unknown} raw - parsed attachment candidate.
     * @returns {{key: string, name: string, mimeType: string, size: number, data: string} | null} clean attachment or null.
     */
    function sanitizePersistedAttachment(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      if (typeof raw.key !== 'string' || raw.key === '') return null
      if (typeof raw.name !== 'string' || typeof raw.mimeType !== 'string') return null
      if (typeof raw.size !== 'number' || !Number.isFinite(raw.size) || raw.size < 0) return null
      if (typeof raw.data !== 'string') return null
      return {
        key: raw.key,
        name: raw.name,
        mimeType: raw.mimeType,
        size: raw.size,
        data: raw.data,
      }
    }

    /**
     * Validate and normalize a queued item restored from sessionStorage.
     *
     * Any item that was mid-flight (`status === 'sending'`) when the page
     * reloaded cannot observe its original HTTP response, so it is downgraded
     * to `held` with `possibly-sent` instead of staying stuck or retrying.
     * @param {unknown} raw - parsed JSON candidate.
     * @returns {object | null} safe queued slot, or null when unusable.
     */
    function sanitizePersistedQueued(raw) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      if (typeof raw.id !== 'string' || raw.id === '') return null
      if (typeof raw.sessionId !== 'string' || typeof raw.directory !== 'string') return null
      if (typeof raw.turnId !== 'string' || typeof raw.turnAt !== 'number' || !Number.isFinite(raw.turnAt)) return null
      const text = typeof raw.text === 'string' ? raw.text : ''
      const attachments = Array.isArray(raw.attachments)
        ? raw.attachments.map(sanitizePersistedAttachment).filter(item => item !== null)
        : []
      if (text.trim() === '' && attachments.length === 0) return null
      let status = raw.status
      let reason = typeof raw.reason === 'string' && raw.reason !== '' ? raw.reason : null
      if (status === 'sending') {
        status = 'held'
        reason = 'possibly-sent'
      } else if (status === 'held') {
        if (reason === null) reason = 'generic'
      } else if (status !== 'queued') {
        return null
      }
      // An old slot may predate request keys. Leave it unkeyed rather than
      // inventing one here, so a restored held send can still be recognized as
      // possibly delivered; the dispatcher assigns a fresh key if it has none.
      const requestKey = typeof raw.requestKey === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(raw.requestKey)
        ? raw.requestKey
        : undefined
      // The fence is opaque and only ever compared for equality by the Host;
      // a stale persisted fence fails closed rather than replaying a key.
      const sendFence = typeof raw.sendFence === 'string' && raw.sendFence !== '' && raw.sendFence.length <= 128
        ? raw.sendFence
        : undefined
      return {
        id: raw.id,
        text,
        attachments,
        sessionId: raw.sessionId,
        directory: raw.directory,
        turnId: raw.turnId,
        turnAt: raw.turnAt,
        status,
        reason,
        ...(requestKey === undefined ? {} : { requestKey }),
        ...(sendFence === undefined ? {} : { sendFence }),
      }
    }

    /**
     * Persist plain-text draft to sessionStorage without throwing on quota/security errors.
     * @param {Storage | null} storage - target storage.
     * @param {string} text - current plain-text draft.
     * @returns {void}
     */
    function writePersistedDraftText(storage, text) {
      if (storage === null) return
      try {
        if (text === '') storage.removeItem(DRAFT_TEXT_STORAGE_KEY)
        else storage.setItem(DRAFT_TEXT_STORAGE_KEY, text)
      } catch {
        // Best-effort persistence; the in-memory draft still stands.
      }
    }

    /**
     * Persist the queued slot to sessionStorage within a bounded payload budget.
     *
     * If the full item with attachments exceeds storage limits, never leave a
     * stripped auto-sending slot behind: degrade to `held` when text remains,
     * or clear the persisted slot for an attachment-only item.
     * @param {Storage | null} storage - target storage.
     * @param {object | null} item - current queued slot.
     * @returns {void}
     */
    function writePersistedQueued(storage, item) {
      if (storage === null) return
      try {
        if (item === null) {
          storage.removeItem(QUEUED_STORAGE_KEY)
          return
        }
        const record = {
          id: item.id,
          text: typeof item.text === 'string' ? item.text : '',
          attachments: Array.isArray(item.attachments) ? item.attachments : [],
          sessionId: item.sessionId,
          directory: item.directory,
          turnId: item.turnId,
          turnAt: item.turnAt,
          status: item.status,
          reason: item.reason ?? null,
          ...(typeof item.requestKey === 'string' && item.requestKey !== '' ? { requestKey: item.requestKey } : {}),
          ...(typeof item.sendFence === 'string' && item.sendFence !== '' ? { sendFence: item.sendFence } : {}),
        }
        const serialized = JSON.stringify(record)
        if (serialized.length <= MAX_PERSISTED_QUEUE_CHARS) {
          try {
            storage.setItem(QUEUED_STORAGE_KEY, serialized)
            return
          } catch {
            // Fall through to text-only held fallback on quota failure.
          }
        }
        if (record.text.trim() !== '') {
          storage.setItem(QUEUED_STORAGE_KEY, JSON.stringify({
            ...record,
            attachments: [],
            status: 'held',
            reason: 'generic',
          }))
        } else {
          storage.removeItem(QUEUED_STORAGE_KEY)
        }
      } catch {
        // Best-effort persistence; the in-memory queue still stands.
      }
    }

    /**
     * Extract the highest numeric suffix from a queue id so future ids never collide.
     * @param {object | null} queued - restored queue slot.
     * @returns {number} seed floor (>= 0).
     */
    function queueSeedFloor(queued) {
      if (queued === null || typeof queued.id !== 'string') return 0
      const match = /^queue-(\d+)$/.exec(queued.id)
      if (match === null) return 0
      const parsed = Number.parseInt(match[1], 10)
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
    }

    /** Order in which deferred config changes are flushed once the turn settles. */
    const CONFIG_KIND_ORDER = { model: 0, thought_level: 1, mode: 2 }

    /**
     * Read pending config edits scoped to the active session and directory.
     * @param {{sessionId: string, directory: string, edits: Record<string, string>} | null} pendingConfigs - stored pending map.
     * @param {string} sessionId - active session id.
     * @param {string} directory - active workspace path.
     * @returns {Record<string, string>} configId -> desired value.
     */
    function pendingConfigsFor(pendingConfigs, sessionId, directory) {
      if (pendingConfigs === null || typeof pendingConfigs !== 'object') return {}
      if (sessionId === '' || directory === '') return {}
      if (pendingConfigs.sessionId !== sessionId || pendingConfigs.directory !== directory) return {}
      return pendingConfigs.edits !== null && typeof pendingConfigs.edits === 'object' ? pendingConfigs.edits : {}
    }

    /**
     * Pick the next deferred config change to apply, pruning any already-matched
     * or no-longer-advertised entries. Model switches run before thought-level
     * switches because changing the model can re-advertise reasoning levels.
     * @param {Record<string, string>} pendingMap - configId -> desired value.
     * @param {Array<object>} configOptions - normalized session config options.
     * @returns {{staleIds: string[], target: {option: object, value: string} | null}} next action.
     */
    function pickNextPendingConfig(pendingMap, configOptions) {
      const byId = new Map()
      for (const option of Array.isArray(configOptions) ? configOptions : []) {
        if (option !== null && typeof option === 'object' && typeof option.id === 'string') {
          byId.set(option.id, option)
        }
      }
      const staleIds = []
      const candidates = []
      for (const [id, value] of Object.entries(pendingMap)) {
        const option = byId.get(id)
        if (option === undefined || option.currentValue === value || !option.choices.some(choice => choice.value === value)) {
          staleIds.push(id)
          continue
        }
        const order = Object.prototype.hasOwnProperty.call(CONFIG_KIND_ORDER, option.kind)
          ? CONFIG_KIND_ORDER[option.kind]
          : 99
        candidates.push({ option, value, order })
      }
      candidates.sort((a, b) => a.order - b.order)
      return {
        staleIds,
        target: candidates.length > 0 ? { option: candidates[0].option, value: candidates[0].value } : null,
      }
    }

    /**
     * Create the shared composer draft & queue store.
     *
     * Kept at module scope in `client.js` so switching between the left panel,
     * right sidebar and DSH conversations preserves text, attachments and any
     * queued message, while `sessionStorage` carries plain-text drafts and
     * queued messages across full browser reloads.
     * @param {Storage | null} [storage] - backing session storage.
     * @returns {object} store API.
     */
    function createDraftStore(storage = null) {
      let initialText = ''
      let initialQueued = null
      if (storage !== null) {
        try {
          const savedText = storage.getItem(DRAFT_TEXT_STORAGE_KEY)
          if (typeof savedText === 'string') initialText = savedText
        } catch {
          initialText = ''
        }
        try {
          const savedQueued = storage.getItem(QUEUED_STORAGE_KEY)
          if (typeof savedQueued === 'string' && savedQueued !== '') {
            initialQueued = sanitizePersistedQueued(JSON.parse(savedQueued))
          }
        } catch {
          initialQueued = null
        }
      }
      let state = {
        text: initialText,
        attachments: [],
        queued: initialQueued,
        pendingConfigs: null,
      }
      let queueSeed = queueSeedFloor(initialQueued)
      let autoQueueId = null
      let activeConfigFlushId = null
      const listeners = new Set()
      const emit = () => {
        for (const listener of [...listeners]) listener()
      }
      return {
        getSnapshot: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        setText(nextOrUpdater) {
          const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(state.text) : nextOrUpdater
          const normalized = typeof next === 'string' ? next : ''
          if (normalized === state.text) return
          state = { ...state, text: normalized }
          writePersistedDraftText(storage, normalized)
          emit()
        },
        setAttachments(nextOrUpdater) {
          const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(state.attachments) : nextOrUpdater
          const normalized = Array.isArray(next) ? next : []
          if (normalized === state.attachments) return
          state = { ...state, attachments: normalized }
          emit()
        },
        setQueued(nextOrUpdater) {
          const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(state.queued) : nextOrUpdater
          const normalized = next !== null && typeof next === 'object' ? next : null
          if (normalized === state.queued) return
          state = { ...state, queued: normalized }
          writePersistedQueued(storage, normalized)
          emit()
        },
        setPendingConfig(sessionId, directory, configId, value) {
          if (typeof sessionId !== 'string' || sessionId === '' || typeof directory !== 'string' || directory === '') return
          if (typeof configId !== 'string' || configId === '' || typeof value !== 'string') return
          const sameSession = state.pendingConfigs !== null
            && state.pendingConfigs.sessionId === sessionId
            && state.pendingConfigs.directory === directory
          const prevEdits = sameSession ? state.pendingConfigs.edits : {}
          if (prevEdits[configId] === value && sameSession) return
          state = {
            ...state,
            pendingConfigs: {
              sessionId,
              directory,
              edits: { ...prevEdits, [configId]: value },
            },
          }
          emit()
        },
        clearPendingConfigs(configIds) {
          if (state.pendingConfigs === null) return
          const removeSet = new Set(Array.isArray(configIds) ? configIds : [])
          if (removeSet.size === 0) return
          const nextEdits = {}
          let changed = false
          for (const [id, value] of Object.entries(state.pendingConfigs.edits)) {
            if (removeSet.has(id)) changed = true
            else nextEdits[id] = value
          }
          if (!changed) return
          state = {
            ...state,
            pendingConfigs: Object.keys(nextEdits).length === 0
              ? null
              : { ...state.pendingConfigs, edits: nextEdits },
          }
          emit()
        },
        clearAllPendingConfigs() {
          if (state.pendingConfigs === null) return
          state = { ...state, pendingConfigs: null }
          emit()
        },
        nextQueueId() {
          queueSeed += 1
          return `queue-${queueSeed}`
        },
        getAutoQueueId: () => autoQueueId,
        claimAutoQueue(id) {
          if (typeof id !== 'string' || id === '' || autoQueueId === id) return false
          autoQueueId = id
          return true
        },
        clearAutoQueue(id) {
          if (id === undefined || autoQueueId === id) autoQueueId = null
        },
        claimConfigFlush(id) {
          if (typeof id !== 'string' || id === '' || activeConfigFlushId !== null) return false
          activeConfigFlushId = id
          return true
        },
        releaseConfigFlush(id) {
          if (id === undefined || activeConfigFlushId === id) activeConfigFlushId = null
        },
      }
    }

    /** Per-tab storage shared by the composer, its queue and the quota cache. */
    const sessionStore = resolveSessionStorage()
    const draftStore = createDraftStore(sessionStore)
    // #endregion draft-store

    /**
     * Format one session's update time for display.
     *
     * The agent may report an ISO string or epoch milliseconds; a numeric
     * value that is too small to be milliseconds is read as seconds. An
     * unusable value yields null, so the row simply omits its time.
     * @param {unknown} value - `updatedAt` from one listed session.
     * @returns {{iso: string, text: string} | null} stable timestamp and localized text.
     */
    function formatSessionTime(value) {
      let milliseconds = null
      if (typeof value === 'number' && Number.isFinite(value)) {
        milliseconds = value
      } else if (typeof value === 'string' && value.trim() !== '') {
        const trimmed = value.trim()
        milliseconds = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed)
      }
      if (milliseconds === null || !Number.isFinite(milliseconds) || milliseconds <= 0) return null
      // Seconds are the only other plausible epoch unit for a live session.
      if (milliseconds < 1e12) milliseconds *= 1000
      const date = new Date(milliseconds)
      if (Number.isNaN(date.getTime())) return null
      const iso = date.toISOString()
      try {
        const text = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
        return { iso, text }
      } catch {
        return { iso, text: date.toLocaleString() }
      }
    }

    /** Compact relative update time for workspace rows; the full date stays in the tooltip. */
    function sessionRowTime(time) {
      if (time === null) return null
      const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(time.iso)) / 60000))
      try {
        const locale = typeof document === 'undefined' ? undefined : document.documentElement.lang || undefined
        const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' })
        if (minutes < 60) return relative.format(minutes === 0 ? 0 : -minutes, 'minute')
        if (minutes < 1440) return relative.format(-Math.floor(minutes / 60), 'hour')
        return relative.format(-Math.floor(minutes / 1440), 'day')
      } catch {
        return time.text
      }
    }

    /**
     * Normalize the Host's advertised session config options.
     *
     * Only `model`, `thought_level` and the native `mode` option are rendered,
     * and every choice comes from the Host: this function never adds a model, a
     * level or a mode it was not told about.
     * @param {unknown} raw - `options` from the state view.
     * @returns {Array<{id: string, kind: 'model' | 'thought_level' | 'mode', name: string, description: string, currentValue: string, choices: Array<{value: string, name: string, group: string, description: string}>}>} usable options.
     */
    function normalizeConfigOptions(raw) {
      if (!Array.isArray(raw)) return []
      const seen = new Set()
      const options = []
      for (const entry of raw) {
        if (typeof entry !== 'object' || entry === null) continue
        if (entry.kind !== 'model' && entry.kind !== 'thought_level' && entry.kind !== 'mode') continue
        if (typeof entry.id !== 'string' || entry.id === '' || seen.has(entry.id)) continue
        const choices = []
        const seenValues = new Set()
        if (Array.isArray(entry.choices)) {
          for (const choice of entry.choices) {
            if (typeof choice !== 'object' || choice === null) continue
            if (typeof choice.value !== 'string' || seenValues.has(choice.value)) continue
            if (typeof choice.name !== 'string' || choice.name.trim() === '') continue
            seenValues.add(choice.value)
            choices.push({
              value: choice.value,
              name: choice.name,
              group: typeof choice.group === 'string' ? choice.group : '',
              description: typeof choice.description === 'string' ? choice.description : '',
            })
          }
        }
        if (choices.length === 0) continue
        const currentValue = typeof entry.currentValue === 'string' ? entry.currentValue : ''
        if (currentValue !== '' && !seenValues.has(currentValue)) {
          choices.unshift({ value: currentValue, name: currentValue, group: '', description: '' })
          seenValues.add(currentValue)
        }
        seen.add(entry.id)
        options.push({
          id: entry.id,
          kind: entry.kind,
          name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name : '',
          description: typeof entry.description === 'string' ? entry.description : '',
          currentValue,
          choices,
        })
      }
      return options
    }

    /**
     * Normalize the Host's announced ACP commands.
     *
     * The Host already bounds, de-duplicates and de-slashes the list; this
     * guard only keeps the subset the menu can address as one typed token. It
     * never invents a command the agent did not announce.
     * @param {unknown} raw - `commands` from the state view.
     * @returns {Array<{name: string, description: string, hint: string | null}>} usable commands in Host order.
     */
    function normalizeCommands(raw) {
      if (!Array.isArray(raw)) return []
      const seen = new Set()
      const commands = []
      for (const entry of raw) {
        if (typeof entry !== 'object' || entry === null) continue
        if (typeof entry.name !== 'string') continue
        let name = entry.name.trim()
        while (name.startsWith('/')) name = name.slice(1).trim()
        if (name === '' || name.length > 80 || /[\s/\u0000-\u001f\u007f]/u.test(name)) continue
        if (seen.has(name)) continue
        seen.add(name)
        commands.push({
          name,
          description: typeof entry.description === 'string' ? entry.description : '',
          hint: typeof entry.hint === 'string' && entry.hint.trim() !== '' ? entry.hint : null,
        })
      }
      return commands
    }

    /**
     * Score one searchable row against the text typed in the menu.
     *
     * Every whitespace-separated token must occur in the name or the extra
     * text; a name that starts with the first token outranks one that only
     * contains it elsewhere.
     * @param {string} query - typed filter text.
     * @param {string} name - the row's leading name.
     * @param {string} [extra] - description, hint or current value.
     * @returns {number | null} rank, or null when the row does not match.
     */
    function queryRank(query, name, extra) {
      // A typed leading slash is the command sigil, not part of the token.
      const cleaned = query.trim().replace(/^\/+/, '')
      const tokens = cleaned.toLocaleLowerCase().split(/\s+/).filter(token => token !== '')
      if (tokens.length === 0) return 0
      const lowerName = name.toLocaleLowerCase()
      const haystack = `${lowerName} ${extra === undefined ? '' : extra.toLocaleLowerCase()}`
      for (const token of tokens) {
        if (!haystack.includes(token)) return null
      }
      if (lowerName.startsWith(tokens[0])) return 2
      return lowerName.includes(tokens[0]) ? 1 : 0
    }

    /**
     * Filter and rank menu rows without adding or rewriting any of them.
     * @param {Array<{searchName: string, searchDetail: string}>} rows - candidate rows.
     * @param {string} query - typed filter text.
     * @returns {Array<object>} matching rows, better matches first, ties in input order.
     */
    function filterMenuRows(rows, query) {
      const ranked = []
      rows.forEach((row, index) => {
        const rank = queryRank(query, row.searchName, row.searchDetail)
        if (rank === null) return
        ranked.push({ row, index, rank })
      })
      ranked.sort((a, b) => b.rank - a.rank || a.index - b.index)
      return ranked.map(entry => entry.row)
    }

    /**
     * Whether this page runs on a touch-first device.
     *
     * Opening the menu from its button skips the automatic search focus there,
     * so the tap does not raise the software keyboard by itself.
     * @returns {boolean} true for a coarse primary pointer.
     */
    function hasCoarsePointer() {
      try {
        return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
      } catch {
        return false
      }
    }

    /**
     * Whether one key event belongs to an IME composition.
     *
     * Safari reports composition keydowns with the legacy sentinel
     * `keyCode === 229` even when `isComposing` is absent or false, so neither
     * the "/" trigger nor any menu shortcut may act on such an event.
     * @param {object} event - React keyboard event.
     * @returns {boolean} true while an IME is composing.
     */
    function isComposingKey(event) {
      const native = event.nativeEvent
      if (native !== null && native !== undefined) {
        if (native.isComposing === true) return true
        if (native.keyCode === 229) return true
      }
      return event.keyCode === 229
    }

    /**
     * Build the directory choices shown before a session starts.
     *
     * The Host's default directory comes first (even when it is not in its
     * project list), followed by the advertised projects in Host order.
     * @param {Array<{path: string, name: string}>} projects - normalized projects.
     * @param {string} defaultDirectory - Host default, or an empty string.
     * @param {(key: string, params?: object) => string} t - translator.
     * @returns {Array<{path: string, name: string}>} directory choices.
     */
    function buildDirectoryOptions(projects, defaultDirectory, t) {
      const options = []
      const seen = new Set()
      if (defaultDirectory !== '') {
        const project = projects.find(candidate => candidate.path === defaultDirectory)
        options.push({
          path: defaultDirectory,
          name: project === undefined ? `${baseName(defaultDirectory)}${t('project.defaultSuffix')}` : project.name,
        })
        seen.add(defaultDirectory)
      }
      for (const project of projects) {
        if (seen.has(project.path)) continue
        seen.add(project.path)
        options.push(project)
      }
      return options
    }

    /**
     * Localized label of one config selector. The agent still names the choices.
     * @param {(key: string, params?: object) => string} t - translator.
     * @param {{kind: 'model' | 'thought_level', name: string}} option - normalized option.
     * @returns {string} label text.
     */
    function configLabel(t, option) {
      return t(`config.${option.kind}`)
    }

    /**
     * Value one config selector should display.
     * @param {{id: string, currentValue: string, choices: Array<{value: string, name: string}>}} option - normalized option.
     * @param {Record<string, string>} edits - values chosen but not yet echoed by the Host.
     * @returns {string} an advertised choice value.
     */
    function configValue(option, edits) {
      const edit = edits[option.id]
      if (typeof edit === 'string' && option.choices.some(choice => choice.value === edit)) return edit
      if (option.choices.some(choice => choice.value === option.currentValue)) return option.currentValue
      return option.choices.length > 0 ? option.choices[0].value : ''
    }

    /**
     * Display name of one option's current choice, from the agent's own names.
     * @param {{id: string, currentValue: string, choices: Array<{value: string, name: string}>}} option - normalized option.
     * @param {Record<string, string>} edits - values chosen but not yet echoed by the Host.
     * @returns {string} advertised choice name, or an empty string for no option.
     */
    function configChoiceName(option, edits) {
      if (option === null || option === undefined) return ''
      const value = configValue(option, edits)
      const choice = option.choices.find(candidate => candidate.value === value)
      return choice === undefined ? value : choice.name
    }

    /**
     * Display name of one native permission mode.
     *
     * The four modes this page knows get a localized label; any other mode the
     * agent advertises keeps the agent's own name. An empty agent name falls
     * back to the id so the chip never shows nothing.
     * @param {(key: string, params?: object) => string} t - translator.
     * @param {string} id - mode id from the agent (`default`, `accept-edits`, ...).
     * @param {string} [agentName] - the agent's own mode name.
     * @returns {string} localized or agent-supplied label.
     */
    function modeLabel(t, id, agentName) {
      const key = `permission.mode.${id}`
      const localized = t(key)
      if (localized !== key) return localized
      const name = typeof agentName === 'string' ? agentName : ''
      return name !== '' ? name : id
    }

    // #region question-options
    /**
     * Strip simple Markdown emphasis/code wrappers from a single-line option.
     * @param {string} raw - raw option segment.
     * @returns {string} clean plain text.
     */
    function stripOptionMarkdown(raw) {
      return raw
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/\*([^*]+)\*/g, '$1')
        .replace(/\s+/g, ' ')
        .trim()
    }

    /**
     * Split one concise option line into `{label, description, recommended, replyText}`.
     * @param {string} body - option text after its list marker.
     * @param {string} marker - list marker such as `1` or `A`.
     * @returns {{label: string, description: string, recommended: boolean, replyText: string} | null} parsed option.
     */
    function parseQuestionOptionBody(body, marker) {
      const cleaned = stripOptionMarkdown(body)
      if (cleaned === '' || cleaned.length > 260) return null
      let label = cleaned
      let description = ''
      const sepMatch = /^(.{1,60}?)(?:\s*[：:]\s*|\s+[—–-]\s+)(.+)$/.exec(cleaned)
      if (sepMatch !== null) {
        label = sepMatch[1].trim()
        description = sepMatch[2].trim()
      }
      let recommended = false
      const recPattern = /\s*(?:[（(]\s*(?:推荐|Recommended)\s*[）)]|\[\s*(?:推荐|Recommended)\s*\])\s*$/i
      if (recPattern.test(label)) {
        recommended = true
        label = label.replace(recPattern, '').trim()
      } else if (/^(?:推荐|Recommended)\s*[:：]\s*/i.test(label)) {
        recommended = true
        label = label.replace(/^(?:推荐|Recommended)\s*[:：]\s*/i, '').trim()
      }
      if (label === '') return null
      const replyText = marker !== '' && label.length <= 4 && description !== ''
        ? `${label} — ${description}`
        : label
      return { label, description, recommended, replyText }
    }

    /**
     * Detect a trailing question with 2-6 concise options in a finished reply.
     *
     * Requires an explicit question/choice cue in the adjacent intro or
     * closing sentence so ordinary numbered summaries or tutorials never turn
     * into choice cards. Fenced code blocks are masked out before scanning.
     * @param {unknown} rawText - assistant Markdown text.
     * @returns {{prompt: string, items: Array<{id: string, marker: string, label: string, description: string, recommended: boolean, replyText: string}>} | null} detected card, or null.
     */
    function extractQuestionOptions(rawText) {
      if (typeof rawText !== 'string') return null
      const trimmed = rawText.trim()
      if (trimmed === '') return null
      const source = trimmed.length > 8000 ? trimmed.slice(-8000) : trimmed
      // Mask fenced code blocks so numbered lines inside code never match.
      const masked = source.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '\n[code]\n')
      const lines = masked.split(/\r?\n/)
      while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
      if (lines.length < 3) return null

      const listMarkerOf = line => {
        let match = /^\s*(\d{1,2})[.)、]\s+(.+)$/.exec(line)
        if (match !== null) return { kind: 'ordered', marker: match[1], index: Number(match[1]), body: match[2] }
        match = /^\s*([A-Fa-f])[.)、:]\s+(.+)$/.exec(line)
        if (match !== null) return { kind: 'letter', marker: match[1].toUpperCase(), index: match[1].toUpperCase().charCodeAt(0) - 64, body: match[2] }
        match = /^\s*[-*•]\s+(?:\*\*|__)?([A-Fa-f1-6])[.)、:](?:\*\*|__)?\s+(.+)$/.exec(line)
        if (match !== null) {
          const raw = match[1].toUpperCase()
          const num = /^\d$/.test(raw) ? Number(raw) : raw.charCodeAt(0) - 64
          return { kind: /^\d$/.test(raw) ? 'ordered' : 'letter', marker: raw, index: num, body: match[2] }
        }
        match = /^\s*[-*•]\s+(.+)$/.exec(line)
        if (match !== null) return { kind: 'bullet', marker: '', index: 0, body: match[1] }
        return null
      }

      // Allow at most one short non-list closing prompt after the list.
      let end = lines.length - 1
      let closing = ''
      if (listMarkerOf(lines[end]) === null) {
        const tailLines = []
        while (end >= 0 && lines[end].trim() !== '' && listMarkerOf(lines[end]) === null && tailLines.length < 2) {
          tailLines.unshift(lines[end].trim())
          end -= 1
        }
        closing = tailLines.join(' ')
        if (closing === '' || closing.length > 140 || closing === '[code]') return null
        while (end >= 0 && lines[end].trim() === '') end -= 1
      }
      if (end < 0) return null

      // Walk backwards across the contiguous trailing option list.
      const rawItems = []
      let continuation = []
      let listStart = end + 1
      for (let i = end; i >= 0; i -= 1) {
        const line = lines[i]
        if (line.trim() === '') {
          if (rawItems.length > 0 && continuation.length === 0) continue
          break
        }
        if (line.trim() === '[code]') return null
        const parsed = listMarkerOf(line)
        if (parsed !== null) {
          const fullBody = continuation.length > 0
            ? `${parsed.body.trim()} ${continuation.join(' ')}`
            : parsed.body.trim()
          rawItems.unshift({ ...parsed, body: fullBody })
          continuation = []
          listStart = i
          if (rawItems.length > 6) return null
          continue
        }
        if (/^\s{2,}\S/.test(line) && continuation.length < 2) {
          continuation.unshift(line.trim())
          continue
        }
        break
      }

      if (rawItems.length < 2 || rawItems.length > 6) return null
      const kind = rawItems[0].kind
      for (let i = 0; i < rawItems.length; i += 1) {
        if (rawItems[i].kind !== kind) return null
        if (kind !== 'bullet' && rawItems[i].index !== i + 1) return null
      }

      // Read the intro paragraph/heading immediately preceding the list.
      let introEnd = listStart - 1
      while (introEnd >= 0 && lines[introEnd].trim() === '') introEnd -= 1
      const introLines = []
      for (let i = introEnd; i >= 0 && introLines.length < 3; i -= 1) {
        const trimmedLine = lines[i].trim()
        if (trimmedLine === '' || trimmedLine === '[code]') break
        if (listMarkerOf(lines[i]) !== null) break
        introLines.unshift(trimmedLine.replace(/^#{1,6}\s+/, ''))
      }
      const intro = introLines.join(' ').trim()
      const cueSource = `${intro} ${closing}`.trim()
      if (cueSource === '') return null
      const hasQuestionMark = /[?？]/.test(cueSource)
      const hasChoiceCue = /(?:choose|select|which\b|prefer|would you like|pick one|let me know.*\b(?:which|option)|options?\s*[:：]|请选择|选择哪|选哪|哪种|哪个|哪项|哪一个|哪款|以下方案|以下选项|以下方式|你更倾向|希望我|请确认|请问|或者直接告诉我)/i.test(cueSource)
      if (!hasQuestionMark && !hasChoiceCue) return null
      if (kind === 'bullet' && !hasQuestionMark && !hasChoiceCue) return null

      const items = []
      for (let i = 0; i < rawItems.length; i += 1) {
        const option = parseQuestionOptionBody(rawItems[i].body, rawItems[i].marker)
        if (option === null) return null
        items.push({ id: `qopt-${i + 1}`, marker: rawItems[i].marker, ...option })
      }
      const promptText = stripOptionMarkdown(intro || closing)
      return { prompt: promptText.length > 180 ? `${promptText.slice(0, 177)}…` : promptText, items }
    }
    // #endregion question-options

    const STYLE = `
.dsh-agchat { --dsh-agchat-pad-inline:16px; --dsh-agchat-pad-block:16px; --dsh-agchat-drawer-gutter:0px; --dsh-agchat-top-chrome: max(env(titlebar-area-y, 0px) + env(titlebar-area-height, 0px), env(safe-area-inset-top, 0px)); --dsh-agchat-safe-left: max(var(--dsh-agchat-pad-inline), env(safe-area-inset-left, 0px)); --dsh-agchat-safe-right: max(var(--dsh-agchat-pad-inline), env(safe-area-inset-right, 0px)); display:flex; flex-direction:column; flex:1 1 auto; min-width:0; min-height:0; width:100%; max-width:100%; overflow-x:clip; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.dsh-agchat, .dsh-agchat *, .dsh-agchat *::before, .dsh-agchat *::after { box-sizing:border-box; }
html[data-platform='darwin'] .dsh-agchat { --dsh-agchat-top-chrome: max(var(--dsh-frame-top-clearance, 0px), env(titlebar-area-y, 0px) + env(titlebar-area-height, 0px), env(safe-area-inset-top, 0px)); }
/* On a drawer-width Host frame the global panel carries a 48px top strip for
   the Host's opener. That strip paints the frame background, not this page, so
   it reads as a separate banner above the chat. Cover the strip with the page
   and keep the opener as the header's leading control: the negative margin
   matches the Host's own padding formula, and the gutter indents the statusbar
   so the title and chips clear the 28px button. Older Hosts without the opener
   (or without :has support) keep the strip and lose nothing. */
body:has([data-sidebar-opener]) [data-sidebar-drawer] [data-global-panel] .dsh-agchat:not([data-surface='right']) { --dsh-agchat-drawer-gutter:40px; margin-top: calc(-1 * max(0px, 48px - var(--dsh-frame-top-clearance, 0px))); }
.dsh-agchat-header { flex:none; min-width:0; max-width:100%; border-bottom:1px solid var(--dsw-alias-border-l2); background: transparent; }
.dsh-agchat:not([data-surface='right']) .dsh-agchat-header { border-bottom-color: transparent; }
.dsh-agchat-statusbar { position:relative; min-width:0; max-width:100%; padding:6px var(--dsh-agchat-safe-right) 6px var(--dsh-agchat-safe-left); padding-top:calc(6px + var(--dsh-agchat-top-chrome)); padding-left:calc(var(--dsh-agchat-safe-left) + var(--dsh-agchat-drawer-gutter)); }
/* The bar's controls ride the same column as the transcript and composer, so
   on a wide window the close button sits at the content edge, not the frame. */
.dsh-agchat-statusbar-inner { position:relative; display:flex; align-items:center; gap:4px; flex-wrap:nowrap; min-width:0; width:100%; max-width:min(var(--dsh-chat-content-width, 760px), 100%); margin-inline:auto; }
.dsh-agchat-spacer { flex:1 1 auto; min-width:0; }
.dsh-agchat-heading { display:flex; flex-direction:column; justify-content:center; flex:0 1 auto; min-width:0; margin-inline-start:2px; }
.dsh-agchat-title { min-width:0; font-size:13px; font-weight:650; line-height:1.3; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.dsh-agchat-sub { display:inline-flex; align-items:center; gap:4px; min-width:0; font-size:11px; line-height:1.3; color: var(--dsw-alias-label-tertiary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.dsh-agchat-sub svg { flex:none; }
/* The Antigravity mark is also the runtime trigger. Keep the text label for
   exceptional states and announce all states through the live region. */
.dsh-agchat-status { display:inline-flex; align-items:center; gap:6px; flex:none; height:28px; padding:0 6px; border:0; border-radius:999px; background:transparent; color: var(--dsw-alias-label-secondary); font:inherit; font-size:12px; line-height:18px; cursor:pointer; transition: background .15s ease; }
.dsh-agchat-status:hover, .dsh-agchat-status[data-open="true"] { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-status:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-status-label { white-space:nowrap; }
.dsh-agchat-status > svg { flex:none; }
.dsh-agchat-status[data-state="working"] { color: var(--dsw-alias-label-primary); }
.dsh-agchat-status[data-state="working"] > svg { color: var(--dsw-alias-state-business-primary); animation: dsh-agchat-pulse 1.4s ease-in-out infinite; }
.dsh-agchat-status[data-state="error"] { color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-status[data-state="stale"] { color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-status[data-state="suspended"] { color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-status[data-state="ready"] > svg { color: var(--dsw-alias-state-success-primary); }
@keyframes dsh-agchat-pulse { 0%, 100% { opacity:1; } 50% { opacity:.35; } }
/* Icon-only header actions: history, more and close. 32px on a mouse, 44px on touch. */
.dsh-agchat-iconbtn { display:inline-flex; align-items:center; justify-content:center; flex:none; width:32px; height:32px; padding:0; border:0; border-radius:999px; background:transparent; color: var(--dsw-alias-label-secondary); cursor:pointer; transition: background .15s ease, color .15s ease; }
.dsh-agchat-iconbtn:hover:not(:disabled), .dsh-agchat-iconbtn[data-open="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-agchat-iconbtn:disabled { opacity:.45; cursor:default; }
.dsh-agchat-iconbtn:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-chip { display:inline-flex; align-items:center; gap:6px; padding:3px 9px; border-radius:999px; border:1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-secondary); font-size:11px; line-height:18px; white-space:nowrap; transition: background .15s ease, border-color .15s ease; }
.dsh-agchat-chip[data-state="working"] { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
.dsh-agchat-chip[data-state="error"] { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-chip[data-state="stale"] { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-chip[data-state="ready"] { color: var(--dsw-alias-label-secondary); border-color: var(--dsw-alias-border-l2); }
/* Disconnected composer: a compact project pill on the left, Start where the
   send button sits. The pill hugs its label instead of stretching a border
   across the whole card. */
.dsh-agchat-start { display:flex; align-items:center; gap:8px; min-width:0; max-width:100%; }
.dsh-agchat-additional-workspaces { flex:none; padding:4px; color:var(--dsw-alias-label-secondary); font-size:12px; }
.dsh-agchat-additional-workspaces summary { cursor:pointer; padding:4px; }
.dsh-agchat-additional-workspaces summary:focus-visible { outline:2px solid var(--dsw-focus-ring-color); }
.dsh-agchat-additional-list { max-height:min(116px, 18dvh); overflow-y:auto; overscroll-behavior:contain; padding:4px; }
.dsh-agchat-additional-workspaces label { display:flex; align-items:center; gap:6px; padding:4px 0; overflow-wrap:anywhere; }
@media (pointer: coarse) {
  .dsh-agchat-additional-workspaces summary, .dsh-agchat-additional-workspaces label { box-sizing:border-box; min-height:44px; }
}
.dsh-agchat-start-project { display:inline-flex; align-items:center; gap:6px; flex:0 1 auto; min-width:0; max-width:min(60%, 320px); height:32px; padding:0 10px 0 12px; border:0; border-radius:999px; background: var(--dsw-specific-selector); color: var(--dsw-alias-label-primary); font:inherit; font-size:13px; line-height:20px; cursor:pointer; transition: background .15s ease; }
.dsh-agchat-start-project:hover:not(:disabled), .dsh-agchat-start-project[aria-expanded="true"] { background: var(--dsw-alias-interactive-bg-hover-solid); }
.dsh-agchat-start-project:disabled { opacity:.5; cursor:default; }
.dsh-agchat-start-project:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-start-project svg { flex:none; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-start-project-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsh-agchat-start-button { flex:none; height:32px; padding:0 16px; }
/* Opened from the composer, the session list rises from the card instead of
   dropping from the header. */
.dsh-agchat-session-popover[data-anchor='composer'] { top:auto; bottom:calc(100% + 6px); left:0; right:auto; }
.dsh-agchat-session-project svg { flex:none; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-button { display:inline-flex; align-items:center; gap:6px; padding:5px 10px; border-radius:8px; border:1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size:12px; line-height:18px; cursor:pointer; transition: background .15s ease, border-color .15s ease, color .15s ease; }
.dsh-agchat-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-button:disabled { opacity:.5; cursor:default; }
.dsh-agchat-header .dsh-agchat-button:not([data-variant="primary"]) { border-color: transparent; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-header .dsh-agchat-button:not([data-variant="primary"]):hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
.dsh-agchat-button[data-variant="primary"] { padding:5px 14px; border-radius:999px; background: var(--dsw-alias-button-primary-fill); border-color: transparent; color: var(--dsw-alias-label-primary-foreground); font-weight:550; }
.dsh-agchat-button[data-variant="primary"]:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.dsh-agchat-button:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-reading-pane { position:relative; display:flex; flex-direction:column; flex:1 1 0; min-width:0; min-height:0; container:dsh-agchat-reading / size; }
.dsh-agchat-scroll { flex:1 1 auto; min-width:0; min-height:0; max-width:100%; overflow-x:hidden; overflow-y:auto; overscroll-behavior:contain; -webkit-overflow-scrolling:touch; padding:var(--dsh-agchat-pad-block) var(--dsh-agchat-safe-right) var(--dsh-agchat-pad-block) var(--dsh-agchat-safe-left); display:flex; flex-direction:column; gap:14px; }
.dsh-agchat:not([data-surface='right']) .dsh-agchat-scroll { gap:18px; }
.dsh-agchat:not([data-surface='right']) .dsh-agchat-scroll > * { width:100%; max-width:min(var(--dsh-chat-content-width, 760px), 100%); margin-inline:auto; }
.dsh-agchat-empty { margin:auto; max-width:min(460px, 100%); display:flex; flex-direction:column; align-items:center; gap:10px; text-align:center; }
.dsh-agchat-empty-badge { display:grid; place-items:center; width:56px; height:56px; border-radius:18px; border:1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-primary); margin-bottom:2px; box-shadow: var(--dsw-shadow-lv1); }
.dsh-agchat[data-surface='right'] .dsh-agchat-empty-badge { width:36px; height:36px; border-radius:10px; }
.dsh-agchat-empty h2 { margin:0; font-size:20px; font-weight:650; letter-spacing:-0.01em; }
.dsh-agchat-empty p { margin:0; font-size:13px; line-height:1.65; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-empty-mode { font-size:11.5px; line-height:18px; padding:0 8px; border-radius:999px; border:1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-row { display:flex; flex-direction:column; gap:6px; min-width:0; max-width:100%; }
.dsh-agchat-row[data-kind="user"] { align-items:flex-end; }
.dsh-agchat-user-stack { display:flex; flex-direction:column; align-items:flex-end; gap:4px; min-width:0; max-width:min(calc(var(--dsh-chat-content-width, 748px) * 0.702), 82%); }
.dsh-agchat-bubble { max-width:100%; min-width:0; padding:10px 16px; border-radius: var(--dsw-radius-xl); background: var(--dsw-specific-bubble); color: var(--dsw-alias-label-primary); font-size: var(--dsh-content-font-size, 14px); line-height: calc(22px + var(--dsh-content-font-delta, 0px)); white-space:pre-wrap; word-break:break-word; }
.dsh-agchat-copy-row { display:flex; align-items:center; gap:6px; min-height:16px; }
.dsh-agchat-copy-wrap { display:inline-flex; align-items:center; }
.dsh-agchat-copy-row .dsh-agchat-copy-wrap[data-copied="true"] { opacity:1; }
.dsh-agchat-copy-row .dsh-agchat-copy-wrap { opacity:0; transition:opacity .12s; }
.dsh-agchat-entry-time { font-size:11px; line-height:16px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dsh-agchat-stop-reason { align-self:flex-start; padding:1px 7px; border-radius:999px; border:1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-markdown-tag); color: var(--dsw-alias-label-tertiary); font-size:11px; line-height:16px; }
.dsh-agchat-row:hover .dsh-agchat-copy-wrap, .dsh-agchat-row:focus-within .dsh-agchat-copy-wrap { opacity:1; }
.dsh-agchat-row[data-kind="user"] .dsh-agchat-copy-row { justify-content:flex-end; gap:10px; }
.dsh-agchat-row[data-kind="user"] .dsh-agchat-copy-wrap { opacity:1; }
.dsh-agchat-row[data-kind="user"] .dsh-agchat-copy { width:24px; min-height:24px; }
@media (pointer: coarse) { .dsh-agchat-row[data-kind="user"] .dsh-agchat-copy { width:44px; min-height:44px; } }
.dsh-agchat-copy { box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; width:20px; height:16px; padding:0; margin:0; border:0; border-radius: var(--dsw-radius-xs); background:transparent; color: var(--dsw-alias-label-secondary); cursor:pointer; }
.dsh-agchat-copy:hover { color: var(--dsw-alias-label-primary); }
.dsh-agchat-copy:focus-visible { outline:1px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:-1px; }
.dsh-agchat-copy[data-copied="true"] { color: var(--dsw-alias-state-success-primary); }
.dsh-agchat-copy[data-state="failed"] { color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-body { min-width:0; max-width:min(760px, 100%); font-size: var(--dsh-content-font-size, 14px); line-height: calc(22px + var(--dsh-content-font-delta, 0px)); white-space:pre-wrap; overflow-wrap:anywhere; }
.dsh-agchat-body[data-streaming="true"]::after { content:"\\258D"; margin-left:2px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-body[data-markdown="true"] { white-space:normal; }
.dsh-agchat-body[data-markdown="true"] > :first-child { margin-top:0; }
.dsh-agchat-body[data-markdown="true"] > :last-child { margin-bottom:0; }
.dsh-agchat-body p { margin:8px 0; }
.dsh-agchat-body h1, .dsh-agchat-body h2, .dsh-agchat-body h3, .dsh-agchat-body h4, .dsh-agchat-body h5, .dsh-agchat-body h6 { margin:14px 0 6px; line-height:1.35; font-weight:650; }
.dsh-agchat-body h1 { font-size:17px; }
.dsh-agchat-body h2 { font-size:15.5px; }
.dsh-agchat-body h3 { font-size:14.5px; }
.dsh-agchat-body h4, .dsh-agchat-body h5, .dsh-agchat-body h6 { font-size:13.5px; }
.dsh-agchat-body ul, .dsh-agchat-body ol { margin:6px 0; padding-inline-start:22px; }
.dsh-agchat-body li { margin:2px 0; }
.dsh-agchat-body li > p { margin:2px 0; }
.dsh-agchat-body blockquote { margin:6px 0; padding:2px 0 2px 10px; border-inline-start:3px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.dsh-agchat-body a { color: var(--dsw-alias-state-business-primary); text-decoration:none; overflow-wrap:anywhere; }
.dsh-agchat-body a:hover { text-decoration:underline; }
.dsh-agchat-body code { font-family: var(--ds-font-family-code, monospace); font-size:12px; background: var(--dsw-alias-markdown-inline-code); border-radius:4px; padding:1px 4px; }
.dsh-agchat-body pre { margin:0; padding:0; max-width:100%; background: var(--dsw-alias-markdown-code-block); overflow-x:auto; overscroll-behavior-x:contain; -webkit-overflow-scrolling:touch; }
.dsh-agchat-body pre code { display:block; padding:10px 12px; background:none; border-radius:0; font-size:12px; line-height:1.55; white-space:pre; }
.dsh-agchat-md-code { margin:8px 0; border:1px solid var(--dsw-alias-border-l2); border-radius:10px; overflow:hidden; max-width:100%; }
.dsh-agchat-md-code-head { display:flex; align-items:center; justify-content:space-between; gap:8px; min-height:28px; padding:3px 8px 3px 12px; border-bottom:1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-markdown-code-block-banner); font-size:11px; line-height:18px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-md-code-lang { font-family: var(--ds-font-family-code, monospace); }
.dsh-agchat-md-copy { flex:none; display:inline-flex; align-items:center; gap:3px; padding:1px 6px; border:0; border-radius:4px; background:transparent; color: var(--dsw-alias-label-secondary); font:inherit; font-size:11px; cursor:pointer; transition: background .15s ease, color .15s ease; }
.dsh-agchat-md-copy:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-md-copy[data-copied="true"] { color: var(--dsw-alias-state-success-primary); }
.dsh-agchat-md-copy[data-copied="true"]::before { content:"✓"; }
.dsh-agchat-md-copy[data-copy-failed="true"] { color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-md-copy:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-md-table { margin:8px 0; max-width:100%; overflow-x:auto; overscroll-behavior-x:contain; -webkit-overflow-scrolling:touch; }
.dsh-agchat-body table { border-collapse:collapse; font-size:12.5px; }
.dsh-agchat-body th, .dsh-agchat-body td { border:1px solid var(--dsw-alias-border-l2); padding:5px 10px; text-align:start; vertical-align:top; }
.dsh-agchat-body th { background: var(--dsw-alias-markdown-code-block-banner); font-weight:650; }
.dsh-agchat-body hr { margin:10px 0; border:0; border-top:1px solid var(--dsw-alias-border-l2); }
.dsh-agchat-md-image, .dsh-agchat-md-html, .dsh-agchat-md-link-literal { color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-md-image, .dsh-agchat-md-html { font-family: var(--ds-font-family-code, monospace); font-size:12px; white-space:pre-wrap; }
.dsh-agchat-md-checkbox { color: var(--dsw-alias-label-secondary); }
.dsh-agchat-attachments { display:flex; flex-wrap:wrap; gap:6px; justify-content:flex-end; min-width:0; max-width:100%; }
.dsh-agchat-draft-attachments { --dsh-agchat-draft-tile:68px; --dsh-agchat-draft-room:24dvh; display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; max-height:clamp(calc(var(--dsh-agchat-draft-tile) + 6px), var(--dsh-agchat-draft-room), calc(2 * var(--dsh-agchat-draft-tile) + 14px)); overflow-y:auto; overscroll-behavior:contain; padding:3px; }
.dsh-agchat-attachment { display:inline-flex; align-items:center; gap:6px; min-width:0; max-width:100%; padding:2px 8px; border-radius:999px; border:1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-secondary); font-size:11px; }
.dsh-agchat-attachment > span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsh-agchat-attachment button { border:0; background:transparent; color:inherit; cursor:pointer; padding:0 0 0 2px; font:inherit; line-height:1; }
.dsh-agchat-draft-image { position:relative; display:inline-flex; flex:0 0 var(--dsh-agchat-draft-tile); max-width:100%; height:var(--dsh-agchat-draft-tile); }
.dsh-agchat-attachment-preview { display:block; box-sizing:border-box; width:100%; min-width:0; height:100%; padding:0; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-card-fill); overflow:hidden; cursor:zoom-in; }
.dsh-agchat-attachment-thumb { display:block; width:100%; height:100%; object-fit:contain; }
.dsh-agchat-draft-image-remove { position:absolute; top:3px; right:3px; display:grid; place-items:center; width:22px; height:22px; padding:0; border:0; border-radius:50%; background:transparent; color:var(--dsw-alias-label-primary); cursor:pointer; }
.dsh-agchat-draft-image-remove > span { display:grid; place-items:center; width:22px; height:22px; border-radius:50%; background:var(--dsw-alias-bg-base); box-shadow:var(--dsw-shadow-lv2); pointer-events:none; }
.dsh-agchat-draft-image-remove:hover:not(:disabled) > span { color:var(--dsw-alias-state-error-primary); }
.dsh-agchat-draft-image-remove:disabled { opacity:.55; cursor:default; }
.dsh-agchat-draft-attachments button:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:1px; }
.dsh-agchat-details { border-left:2px solid var(--dsw-alias-border-l2); padding-left:10px; }
.dsh-agchat-details[data-thinking="true"] { border-left-color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-details summary { cursor:pointer; font-size:11.5px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-details[data-thinking="true"] summary { color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-details div { margin-top:6px; font-size:12px; line-height:1.6; white-space:pre-wrap; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-tools { display:flex; flex-direction:column; gap:6px; min-width:0; container:dsh-agchat-tool-list / inline-size; }
.dsh-agchat-tools-group[open] > .dsh-agchat-tools { margin-top:6px; }
.dsh-agchat-tools-summary { display:list-item; cursor:pointer; min-height:24px; line-height:24px; padding:1px 6px; margin-inline-start:-6px; border-radius:8px; font-size:12px; color: var(--dsw-alias-label-secondary); transition: background .15s ease; }
.dsh-agchat-tools-summary:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-tools-summary:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:2px; }
.dsh-agchat-activity-jump { display:inline-flex; align-items:center; justify-self:start; align-self:flex-start; gap:6px; min-width:0; max-width:100%; padding:3px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:999px; background:var(--dsw-alias-card-fill); color:var(--dsw-alias-label-secondary); font:inherit; font-size:11px; line-height:1.4; cursor:pointer; }
.dsh-agchat-activity-jump:hover { background:var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-activity-jump:focus-visible, .dsh-agchat-tool:focus { outline:2px solid var(--dsw-focus-ring-color); outline-offset:2px; }
.dsh-agchat-activity-jump-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsh-agchat-activity-jump-status { flex:none; }
.dsh-agchat-activity-jump[data-tone='running'] .dsh-agchat-activity-jump-status { color:var(--dsw-alias-state-business-primary); }
.dsh-agchat-activity-jump[data-tone='done'] .dsh-agchat-activity-jump-status { color:var(--dsw-alias-state-success-primary); }
.dsh-agchat-activity-jump[data-tone='error'] .dsh-agchat-activity-jump-status { color:var(--dsw-alias-state-error-primary); }
.dsh-agchat-file-chips { display:flex; flex-wrap:nowrap; gap:4px; max-width:100%; overflow-x:auto; margin:0; padding:2px 0; list-style:none; }
.dsh-agchat-file-chips > li { flex:0 0 auto; min-width:0; max-width:100%; }
.dsh-agchat-tools-group[data-running="true"] .dsh-agchat-tools-summary { color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-tools-group[data-unsuccessful="true"] .dsh-agchat-tools-summary { color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-tool { border:1px solid var(--dsw-alias-border-l2); border-radius:10px; background: var(--dsw-alias-card-fill); padding:7px 10px; font-size:12px; min-width:0; transition: border-color .15s ease; }
.dsh-agchat-tool[data-tone="running"] { border-color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-tool[data-tone="error"] { border-color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-tool-head { display:grid; grid-template-columns:auto minmax(0, 1fr) auto; grid-template-areas:"kind title meta"; align-items:start; gap:4px 8px; min-width:0; line-height:18px; }
.dsh-agchat-tool-head:not([data-kind]) { grid-template-columns:minmax(0, 1fr) auto; grid-template-areas:"title meta"; }
.dsh-agchat-tool-head:not([data-meta]) { grid-template-columns:auto minmax(0, 1fr); grid-template-areas:"kind title"; }
.dsh-agchat-tool-head:not([data-kind]):not([data-meta]) { grid-template-columns:minmax(0, 1fr); grid-template-areas:"title"; }
.dsh-agchat-tool-kind { grid-area:kind; justify-self:start; min-width:0; max-width:min(100%, 9em); box-sizing:border-box; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; padding:1px 5px; border-radius:4px; background: var(--dsw-alias-markdown-tag); color: var(--dsw-alias-label-secondary); font-size:11px; line-height:16px; }
.dsh-agchat-tool-title { grid-area:title; min-width:0; overflow-wrap:anywhere; white-space:pre-wrap; }
.dsh-agchat-tool-title[data-command] { font-family:var(--ds-font-family-code, monospace); }
.dsh-agchat-tool-meta { grid-area:meta; justify-self:end; display:flex; align-items:baseline; gap:8px; min-width:0; max-width:100%; white-space:nowrap; }
.dsh-agchat-tool-status { min-width:0; max-width:10em; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color: var(--dsw-alias-label-secondary); font-size:11px; }
.dsh-agchat-tool-time { flex:none; white-space:nowrap; color:var(--dsw-alias-label-tertiary); font-size:10.5px; font-variant-numeric:tabular-nums; }
.dsh-agchat-tool-meta .dsh-agchat-tool-time { min-width:7ch; text-align:end; }
@container dsh-agchat-tool-list (max-width: 360px) {
  .dsh-agchat-tool-head { grid-template-columns:minmax(0, 1fr) minmax(0, 2fr); grid-template-areas:"kind meta" "title title"; }
  .dsh-agchat-tool-head:not([data-kind]) { grid-template-columns:minmax(0, 1fr); grid-template-areas:"meta" "title"; }
  .dsh-agchat-tool-head:not([data-meta]) { grid-template-columns:minmax(0, 1fr); grid-template-areas:"kind" "title"; }
  .dsh-agchat-tool-head:not([data-kind]):not([data-meta]) { grid-template-areas:"title"; }
}
.dsh-agchat-tool[data-tone="running"] .dsh-agchat-tool-status { color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-tool[data-tone="done"] .dsh-agchat-tool-status { color: var(--dsw-alias-state-success-primary); }
.dsh-agchat-tool[data-tone="error"] .dsh-agchat-tool-status { color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-tool-detail { margin-top:4px; color: var(--dsw-alias-label-secondary); font-family: var(--ds-font-family-code, monospace); font-size:11px; line-height:1.5; white-space:pre-wrap; overflow-wrap:anywhere; max-height:180px; overflow:auto; }
.dsh-agchat-tool-detail-fold { margin-top:4px; min-width:0; }
.dsh-agchat-tool-detail-fold[open] .dsh-agchat-tool-detail { max-height:none; }
.dsh-agchat-tool-detail-more { cursor:pointer; font-size:11px; line-height:1.5; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-tool-detail-more:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:2px; }
.dsh-agchat-tool-locations { display:flex; flex-wrap:wrap; gap:4px; list-style:none; margin:5px 0 0; padding:0; }
.dsh-agchat-tool-locations li { min-width:0; padding:1px 5px; border-radius:4px; background:var(--dsw-alias-markdown-tag); color:var(--dsw-alias-label-secondary); font-size:11px; overflow-wrap:anywhere; }
.dsh-agchat-autoreview { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 6px; margin-top:4px; font-size:11px; line-height:1.45; color:var(--dsw-alias-label-secondary); min-width:0; overflow-wrap:anywhere; }
.dsh-agchat-autoreview-badge { display:inline-block; padding:1px 6px; border-radius:4px; background:var(--dsw-alias-markdown-tag); font-weight:550; }
.dsh-agchat-autoreview[data-decision="approved"] .dsh-agchat-autoreview-badge { color:var(--dsw-alias-state-success-primary); }
.dsh-agchat-autoreview[data-decision="escalated"] .dsh-agchat-autoreview-badge { color:var(--dsw-alias-state-warn-primary); }
.dsh-agchat-autoreview-trigger { min-width:0; overflow-wrap:anywhere; }
.dsh-agchat-autoreview-detail { min-width:0; padding:0 4px; border-radius:3px; background:var(--dsw-alias-markdown-inline-code); font-family:var(--ds-font-family-code, monospace); font-size:10.5px; overflow-wrap:anywhere; }
.dsh-agchat-diff-index-list { display:grid; gap:4px; list-style:none; padding:0; margin:4px 0 0; }
.dsh-agchat-diff-index-list li { display:flex; align-items:baseline; flex-wrap:wrap; gap:4px; min-width:0; overflow-wrap:anywhere; }
.dsh-agchat-diff-index-list .dsh-agchat-button { min-width:0; max-width:100%; text-align:start; white-space:normal; overflow-wrap:anywhere; }
.dsh-agchat-diff-index-list code { min-width:0; overflow-wrap:anywhere; }
.dsh-agchat-tool-diffs { display:flex; flex-direction:column; gap:5px; margin-top:5px; min-width:0; }
.dsh-agchat-tool-diff { border:1px solid var(--dsw-alias-border-l2); border-radius:6px; background: var(--dsw-alias-markdown-code-block); padding:4px 6px; min-width:0; }
.dsh-agchat-diff-path { cursor:pointer; font-family: var(--ds-font-family-code, monospace); font-size:10.5px; line-height:1.5; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-diff-path:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:2px; }
.dsh-agchat-diff-body { display:flex; flex-direction:column; gap:2px; margin-top:4px; min-width:0; }
.dsh-agchat-diff-label { font-size:10px; line-height:1.4; text-transform:uppercase; letter-spacing:.04em; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-diff-old, .dsh-agchat-diff-new { margin:0; padding:4px 6px; border-radius:4px; max-height:160px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; font-family: var(--ds-font-family-code, monospace); font-size:10.5px; line-height:1.5; }
.dsh-agchat-diff-old { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-code-diff-deleted); }
.dsh-agchat-diff-new { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-code-diff-added); }
.dsh-agchat-diff-truncated { margin-top:3px; font-size:10px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-diff-stats { display:inline-flex; gap:6px; margin-inline-start:6px; font-family: var(--ds-font-family-code, monospace); font-size:10px; line-height:1.5; white-space:nowrap; }
.dsh-agchat-diff-stats[data-partial="true"] { opacity:.75; }
.dsh-agchat-diff-stat-add { color: var(--dsw-alias-state-success-primary); }
.dsh-agchat-diff-stat-del { color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-diff-lines { margin:0; padding:4px 6px; border-radius:4px; background: var(--dsw-alias-markdown-code-block); max-height:220px; overflow:auto; font-family: var(--ds-font-family-code, monospace); font-size:10.5px; line-height:1.5; }
.dsh-agchat-diff-line { display:flex; gap:6px; min-width:0; white-space:pre-wrap; overflow-wrap:anywhere; }
.dsh-agchat-diff-line[data-kind="add"] { background: var(--dsw-alias-code-diff-added); color: var(--dsw-alias-label-primary); }
.dsh-agchat-diff-line[data-kind="del"] { background: var(--dsw-alias-code-diff-deleted); color: var(--dsw-alias-label-secondary); }
.dsh-agchat-diff-mark { flex:none; width:1ch; text-align:center; color: var(--dsw-alias-label-tertiary); user-select:none; }
.dsh-agchat-diff-text { min-width:0; overflow-wrap:anywhere; }
.dsh-agchat-diff-fold { display:block; width:100%; margin:2px 0; padding:2px 4px; border:0; border-radius:4px; background: var(--dsw-alias-markdown-code-block-banner); color: var(--dsw-alias-label-tertiary); font:inherit; font-size:10px; line-height:1.5; text-align:start; cursor:pointer; }
.dsh-agchat-diff-fold:hover { background: var(--dsw-alias-card-fill-hover); color: var(--dsw-alias-label-secondary); }
.dsh-agchat-diff-fold:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:2px; }
.dsh-agchat-plans { display:flex; flex-direction:column; gap:6px; padding:4px 0; min-width:0; }
.dsh-agchat-plan { border-left:2px solid var(--dsw-alias-border-l2); padding:2px 0 2px 8px; min-width:0; }
.dsh-agchat-plan[data-type="markdown"] { border-left-color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-plan-head { display:flex; align-items:baseline; gap:8px; cursor:pointer; font-size:11.5px; line-height:1.5; color: var(--dsw-alias-label-secondary); min-width:0; }
.dsh-agchat-plan-head:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:2px; }
.dsh-agchat-plan-chevron { flex:none; display:inline-block; width:1em; color: var(--dsw-alias-label-tertiary); transition: transform .12s ease; }
.dsh-agchat-plan[open] > .dsh-agchat-plan-head .dsh-agchat-plan-chevron { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .dsh-agchat-plan-chevron { transition:none; } }
.dsh-agchat-plan-title { flex:none; }
.dsh-agchat-plan-count { margin-inline-start:auto; flex:none; color: var(--dsw-alias-label-tertiary); font-variant-numeric:tabular-nums; }
.dsh-agchat-plan-path { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-family: var(--ds-font-family-code, monospace); font-size:10px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-plan-list { list-style:none; margin:4px 0 0; padding:0; display:flex; flex-direction:column; gap:3px; }
.dsh-agchat-plan-list li { display:flex; align-items:flex-start; gap:6px; font-size:12px; line-height:1.5; min-width:0; }
.dsh-agchat-plan-mark { flex:none; width:1.1em; text-align:center; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-plan-list li[data-status="in_progress"] .dsh-agchat-plan-mark { color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-plan-list li[data-status="completed"] .dsh-agchat-plan-mark { color: var(--dsw-alias-state-success-primary); }
.dsh-agchat-plan-list li[data-status="completed"] .dsh-agchat-plan-entry { color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-plan-entry { min-width:0; overflow-wrap:anywhere; }
.dsh-agchat-plan-document { margin:4px 0 0; padding:4px 6px; max-height:240px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; font-family: var(--ds-font-family-code, monospace); font-size:10.5px; line-height:1.5; border:1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-markdown-code-block); border-radius:4px; }
.dsh-agchat-plan-empty { margin:4px 0 0; font-size:11.5px; color: var(--dsw-alias-label-tertiary); }
/* Plan dock above the composer: one compact progress row that unfolds into the
   checklist, so a long plan never pushes the input out of view. */
.dsh-agchat-plan-dock { border:1px solid var(--dsw-alias-border-l2); border-radius:10px; background: var(--dsw-alias-card-fill); padding:4px 9px; min-width:0; }
.dsh-agchat-plan-dock-row { position:relative; display:flex; align-items:center; gap:8px; min-height:24px; padding-bottom:4px; list-style:none; cursor:pointer; font-size:12px; line-height:1.5; color: var(--dsw-alias-label-secondary); min-width:0; }
.dsh-agchat-plan-dock-row::-webkit-details-marker { display:none; }
.dsh-agchat-plan-dock-row:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:2px; }
.dsh-agchat-plan-dock-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsh-agchat-plan-dock-mark { flex:none; color:var(--dsw-alias-state-business-primary); }
.dsh-agchat-plan-dock-mark[data-active='true'] { animation:dsh-agchat-spin 2.2s linear infinite; }
.dsh-agchat-plan-dock[data-complete='true'] .dsh-agchat-plan-dock-mark { color:var(--dsw-alias-state-success-primary); }
.dsh-agchat-plan-dock[data-streaming="true"] .dsh-agchat-plan-dock-title { color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-plan-dock[data-complete="true"] .dsh-agchat-plan-dock-title { color: var(--dsw-alias-state-success-primary); }
.dsh-agchat-plan-dock-count { flex:none; color: var(--dsw-alias-label-tertiary); font-variant-numeric:tabular-nums; }
.dsh-agchat-plan-dock-bar { position:absolute; inset:auto 0 0; height:3px; border-radius:999px; background: var(--dsw-alias-border-l2); overflow:hidden; }
.dsh-agchat-plan-dock-fill { display:block; height:100%; border-radius:999px; background: var(--dsw-alias-state-business-primary); }
.dsh-agchat-plan-dock[data-complete="true"] .dsh-agchat-plan-dock-fill { background: var(--dsw-alias-state-success-primary); }
.dsh-agchat-plan-dock[open] > .dsh-agchat-plan-dock-row .dsh-agchat-plan-chevron { transform: rotate(90deg); }
.dsh-agchat-plan-dock > .dsh-agchat-plan-list, .dsh-agchat-plan-dock > .dsh-agchat-plan-document, .dsh-agchat-plan-dock > .dsh-agchat-plan-empty { margin-top:6px; }
.dsh-agchat-plan-dock > .dsh-agchat-plan-list { max-height:min(180px, 24dvh); overflow:auto; }
.dsh-agchat-plan-dock > .dsh-agchat-plan-document { max-height:min(240px, 24dvh); }
@media (pointer: coarse) {
  .dsh-agchat-activity-jump, .dsh-agchat-plan-dock-row { min-height:44px; }
}
.dsh-agchat-resources { display:flex; flex-direction:column; gap:6px; margin-top:6px; min-width:0; }
.dsh-agchat-resource { border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background: var(--dsw-alias-card-fill); padding:6px 8px; font-size:12px; min-width:0; }
.dsh-agchat-resource-head { display:flex; align-items:baseline; gap:6px; min-width:0; }
.dsh-agchat-resource-kind { flex:none; padding:1px 5px; border-radius:4px; background: var(--dsw-alias-markdown-tag); color: var(--dsw-alias-label-tertiary); font-size:10px; line-height:14px; }
.dsh-agchat-resource-name { min-width:0; overflow-wrap:anywhere; font-weight:600; }
.dsh-agchat-resource-uri { display:block; margin-top:2px; font-family: var(--ds-font-family-code, monospace); font-size:10.5px; line-height:1.5; color: var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
.dsh-agchat-resource-description { margin-top:2px; font-size:11px; line-height:1.5; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-resource-meta { margin-top:2px; font-size:10.5px; overflow-wrap:anywhere; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-resource-preview { margin-top:4px; min-width:0; }
.dsh-agchat-resource-preview summary { cursor:pointer; font-size:11px; line-height:1.5; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-resource-preview summary:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:2px; }
.dsh-agchat-resource-preview pre { margin:4px 0 0; max-height:140px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; font-family: var(--ds-font-family-code, monospace); font-size:10.5px; line-height:1.5; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-resource-truncated { margin-top:2px; font-size:10px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-images { display:flex; flex-wrap:wrap; gap:8px; min-width:0; max-width:100%; }
.dsh-agchat-images img { max-width:min(240px, 100%); max-height:180px; height:auto; border-radius:8px; border:1px solid var(--dsw-alias-border-l1); }
.dsh-agchat-image { display:inline-flex; max-width:100%; padding:0; border:0; border-radius:8px; background:transparent; cursor:zoom-in; }
.dsh-agchat-image:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-notice { font-size:12px; color: var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
.dsh-agchat-notice[data-level="error"] { color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-acp-notice { display:flex; flex-direction:column; gap:2px; padding:8px 10px; border:1px solid var(--dsw-alias-border-l2); border-inline-start:3px solid var(--dsw-alias-state-business-primary); border-radius:8px; background:var(--dsw-alias-card-fill); color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.5; min-width:0; overflow-wrap:anywhere; }
.dsh-agchat-acp-notice[data-severity="warning"] { border-inline-start-color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-acp-notice[data-severity="error"] { border-inline-start-color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-acp-notice-title { color:var(--dsw-alias-label-primary); font-weight:600; }
.dsh-agchat-acp-notice-body { color:var(--dsw-alias-label-secondary); white-space:pre-wrap; }
.dsh-agchat-inline-link { color: var(--dsw-alias-state-business-primary); text-decoration:underline; overflow-wrap:anywhere; }
.dsh-agchat-inline-link:hover { opacity:.85; }
.dsh-agchat-inline-link:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); border-radius:3px; }
.dsh-agchat-compaction { display:flex; flex-direction:column; gap:6px; padding:8px 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-card-fill); font-size:12px; line-height:1.5; min-width:0; }
.dsh-agchat-compaction[data-status="failed"] { border-color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-compaction[data-status="cancelled"] { border-color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-compaction-head { display:flex; align-items:baseline; flex-wrap:wrap; gap:6px; min-width:0; }
.dsh-agchat-compaction-badge { color:var(--dsw-alias-label-primary); font-weight:600; }
.dsh-agchat-compaction-status { color:var(--dsw-alias-label-tertiary); }
.dsh-agchat-compaction-error { color:var(--dsw-alias-state-error-primary); white-space:pre-wrap; overflow-wrap:anywhere; }
.dsh-agchat-compaction-note { color:var(--dsw-alias-label-tertiary); }
.dsh-agchat-compaction-truncated { color:var(--dsw-alias-label-tertiary); font-size:11px; }
.dsh-agchat-compaction-images { display:flex; flex-wrap:wrap; gap:8px; }
.dsh-agchat-compaction-images img { max-width:min(240px, 100%); max-height:180px; height:auto; border-radius:8px; border:1px solid var(--dsw-alias-border-l1); }
.dsh-agchat-banner { display:flex; align-items:flex-start; gap:8px; padding:8px 10px; border-radius:8px; border:1px solid var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); font-size:12px; line-height:1.5; background: var(--dsw-alias-card-fill); overflow-wrap:anywhere; }
.dsh-agchat-banner > span { flex:1 1 auto; min-width:0; overflow-wrap:anywhere; }
.dsh-agchat-banner[data-level="warn"] { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-banner button { margin-left:auto; flex:none; }
.dsh-agchat-alerts { position:sticky; top:0; z-index:6; display:flex; flex-direction:column; gap:8px; background: var(--dsw-alias-bg-base); }
.dsh-agchat-banner-text { flex:1 1 auto; min-width:0; }
.dsh-agchat-resume-options button { margin-top:6px; max-width:100%; text-align:start; white-space:normal; }
.dsh-agchat-error-detail { display:block; margin-top:4px; font-family: var(--ds-font-family-code, monospace); font-size:11px; line-height:1.5; white-space:pre-wrap; overflow-wrap:anywhere; }
.dsh-agchat-permission { max-height:min(36vh, 16rem); overflow:auto; overscroll-behavior:contain; border:1px solid var(--dsw-alias-state-warn-primary); border-radius:12px; background: var(--dsw-specific-input-major); padding:12px 14px; display:flex; flex-direction:column; gap:8px; box-shadow: var(--dsw-shadow-lv2); }
.dsh-agchat-permission-title { font-size:12.5px; font-weight:650; color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-permission-body { font-size:12px; line-height:1.5; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-permission-info { flex:0 1 auto; min-width:0; min-height:2.5em; overflow:auto; }
.dsh-agchat-permission-info:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:-2px; }
.dsh-agchat-permission-body ul { margin:4px 0; padding-inline-start:18px; }
.dsh-agchat-permission-body > pre { margin:4px 0 0; white-space:pre-wrap; overflow-wrap:anywhere; }
.dsh-agchat-permission-info :is(.dsh-agchat-diff-lines, .dsh-agchat-diff-old, .dsh-agchat-diff-new) { max-height:none; }
.dsh-agchat-permission-preview-note { flex:none; font-size:12px; line-height:1.4; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-permission-preview-note[data-incomplete="true"] { color:var(--dsw-alias-state-warn-primary); }
.dsh-agchat-permission-actions { display:flex; flex-wrap:wrap; gap:6px; flex:none; }
.dsh-agchat-elicitation { max-height:min(44vh, 22rem); overflow:auto; overscroll-behavior:contain; border:1px solid var(--dsw-alias-border-l2); border-radius:14px; background: var(--dsw-specific-input-major); padding:12px 14px; display:flex; flex-direction:column; gap:10px; box-shadow: var(--dsw-shadow-lv2); }
.dsh-agchat-elicitation-host-row { display:flex; align-items:baseline; gap:6px; flex-wrap:wrap; min-width:0; }
.dsh-agchat-elicitation-host-label, .dsh-agchat-elicitation-address-label { flex:none; font-size:10.5px; line-height:1.5; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-elicitation-host { min-width:0; font-size:12.5px; font-weight:650; line-height:1.45; color: var(--dsw-alias-label-primary); white-space:normal; overflow-wrap:anywhere; word-break:break-word; }
.dsh-agchat-elicitation-host[data-suspicious="true"] { color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-elicitation-address { display:block; min-width:0; margin-top:2px; padding:6px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background: var(--dsw-alias-bg-base); font-family: var(--ds-font-family-code, monospace); font-size:11px; line-height:1.5; color: var(--dsw-alias-label-secondary); white-space:normal; overflow-wrap:anywhere; word-break:break-word; }
.dsh-agchat-elicitation-warning { font-size:11.5px; line-height:1.45; color: var(--dsw-alias-state-warn-primary); overflow-wrap:anywhere; }
.dsh-agchat-elicitation-completed { font-size:11.5px; font-weight:600; color: var(--dsw-alias-state-success-primary); }
.dsh-agchat-qcard { display:flex; flex-direction:column; gap:8px; min-width:0; max-width:min(760px, 100%); margin-top:4px; padding:10px 12px; border:1px solid var(--dsw-alias-border-l2); border-radius:14px; background: var(--dsw-alias-card-fill); }
.dsh-agchat-qcard-head { display:flex; align-items:flex-start; gap:8px; min-width:0; }
.dsh-agchat-qcard-heading { display:flex; flex-direction:column; gap:2px; flex:1 1 auto; min-width:0; }
.dsh-agchat-qcard-title { font-size:12.5px; font-weight:650; line-height:1.4; color: var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.dsh-agchat-qcard-subtitle { font-size:11.5px; line-height:1.45; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-qcard-dismiss { flex:none; display:inline-flex; align-items:center; justify-content:center; width:24px; height:24px; padding:0; border:1px solid transparent; border-radius:6px; background:transparent; color: var(--dsw-alias-label-tertiary); font:inherit; font-size:14px; line-height:1; cursor:pointer; }
.dsh-agchat-qcard-dismiss:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-agchat-qcard-dismiss:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-qcard-fields { display:flex; flex-direction:column; gap:10px; min-width:0; }
.dsh-agchat-qcard-field { display:flex; flex-direction:column; gap:6px; min-width:0; }
.dsh-agchat-qcard-field-label { display:flex; align-items:baseline; gap:6px; flex-wrap:wrap; font-size:12px; font-weight:600; line-height:1.4; color: var(--dsw-alias-label-primary); }
.dsh-agchat-qcard-field-hint { font-size:11px; font-weight:400; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-qcard-list { display:flex; flex-direction:column; gap:6px; min-width:0; }
.dsh-agchat-qcard-option-row { display:flex; align-items:stretch; gap:6px; min-width:0; }
.dsh-agchat-qcard-option { flex:1 1 auto; display:flex; align-items:flex-start; gap:10px; min-width:0; padding:9px 11px; border:1px solid var(--dsw-alias-border-l2); border-radius:10px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font:inherit; text-align:start; cursor:pointer; transition: border-color .15s ease, background .15s ease; }
.dsh-agchat-qcard-option:hover:not(:disabled) { border-color: var(--dsw-alias-border-l3); background: var(--dsw-alias-card-fill-hover); }
.dsh-agchat-qcard-option[data-selected="true"] { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-state-business-tertiary); }
.dsh-agchat-qcard-option:disabled { opacity:.55; cursor:default; }
.dsh-agchat-qcard-option:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-qcard-indicator { flex:none; display:grid; place-items:center; width:16px; height:16px; margin-top:2px; border:1.5px solid var(--dsw-alias-border-l3); border-radius:999px; color: var(--dsw-alias-label-on-color); transition: border-color .15s ease, background .15s ease; }
.dsh-agchat-qcard-indicator[data-kind="multi"] { border-radius:4px; }
.dsh-agchat-qcard-option[data-selected="true"] .dsh-agchat-qcard-indicator { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-state-business-primary); }
.dsh-agchat-qcard-option-body { display:flex; flex-direction:column; gap:2px; flex:1 1 auto; min-width:0; }
.dsh-agchat-qcard-option-top { display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0; }
.dsh-agchat-qcard-marker { flex:none; min-width:18px; padding:0 5px; border-radius:5px; background: var(--dsw-alias-markdown-tag); color: var(--dsw-alias-label-secondary); font-size:11px; line-height:17px; font-weight:600; text-align:center; }
.dsh-agchat-qcard-option-label { min-width:0; overflow-wrap:anywhere; font-size:13px; font-weight:550; line-height:1.4; }
.dsh-agchat-qcard-badge { flex:none; padding:0 6px; border-radius:999px; background: var(--dsw-alias-state-business-tertiary); color: var(--dsw-alias-state-business-primary); font-size:10.5px; line-height:17px; font-weight:600; }
.dsh-agchat-qcard-option-desc { font-size:11.5px; line-height:1.45; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-qcard-fill { flex:none; align-self:center; padding:5px 8px; border:1px solid transparent; border-radius:8px; background:transparent; color: var(--dsw-alias-label-tertiary); font:inherit; font-size:11px; line-height:16px; cursor:pointer; }
.dsh-agchat-qcard-option-row:hover .dsh-agchat-qcard-fill, .dsh-agchat-qcard-fill:focus-visible { border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.dsh-agchat-qcard-fill:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-agchat-qcard-fill:disabled { opacity:.5; cursor:default; }
.dsh-agchat-qcard-fill:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-qcard-input { width:100%; min-width:0; padding:7px 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font:inherit; font-size:12.5px; line-height:18px; }
.dsh-agchat-qcard-input:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-qcard-other { display:flex; align-items:center; gap:6px; min-width:0; }
.dsh-agchat-qcard-other .dsh-agchat-qcard-input { flex:1 1 auto; }
.dsh-agchat-qcard-error { font-size:11.5px; line-height:1.45; color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-qcard-actions { display:flex; flex-wrap:wrap; align-items:center; gap:6px; flex:none; }
.dsh-agchat-qcard-bool { display:flex; gap:6px; flex-wrap:wrap; }
.dsh-agchat-qcard-bool .dsh-agchat-qcard-option { flex:0 1 auto; min-width:88px; }
.dsh-agchat-activity-static { display:block; cursor:default; }
.dsh-agchat-activity-line { display:inline-flex; flex-wrap:wrap; gap:2px 6px; max-width:calc(100% - 1.4em); vertical-align:bottom; }
.dsh-agchat-activity-static > .dsh-agchat-activity-line { max-width:100%; }
.dsh-agchat-activity-plan, .dsh-agchat-activity-diff-count { flex:none; color: var(--dsw-alias-state-business-primary); font-variant-numeric:tabular-nums; }
.dsh-agchat-activity-subagents { flex:none; min-height:20px; padding:0 6px; border:1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xs); background:transparent; color: var(--dsw-alias-state-business-primary); font:inherit; font-size:11px; line-height:18px; cursor:pointer; }
.dsh-agchat-activity-subagents:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-activity-subagents:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-tool-detail:focus-visible, .dsh-agchat-diff-old:focus-visible, .dsh-agchat-diff-new:focus-visible, .dsh-agchat-plan-document:focus-visible, .dsh-agchat-resource-preview pre:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:2px; }
.dsh-agchat-activity-label { min-width:0; text-overflow:ellipsis; white-space:nowrap; overflow:hidden; }
.dsh-agchat-activity-time { margin-inline-start:8px; color:var(--dsw-alias-label-tertiary); font-variant-numeric:tabular-nums; }
.dsh-agchat-activity-thought { padding:6px 0; white-space:pre-wrap; overflow-wrap:anywhere; color:var(--dsw-alias-label-secondary); }
.dsh-agchat-draft-waiting, .dsh-agchat-receipt { color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.4; overflow-wrap:anywhere; }
.dsh-agchat-receipts { display:flex; flex-direction:column; gap:4px; }
.dsh-agchat-tools-group[open] > .dsh-agchat-receipts { margin-top:6px; }
.dsh-agchat-history { flex:none; display:flex; flex-direction:column; gap:8px; min-width:0; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background: var(--dsw-alias-card-fill); padding:10px 12px; }
.dsh-agchat-history:focus { outline:none; }
.dsh-agchat-history-head { display:flex; align-items:flex-start; gap:8px; }
.dsh-agchat-history-heading { display:flex; flex-direction:column; gap:2px; flex:1 1 auto; min-width:0; }
.dsh-agchat-history-title { font-size:12.5px; font-weight:650; line-height:1.3; }
.dsh-agchat-history-project { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-family: var(--ds-font-family-code, monospace); font-size:11px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-history-close { flex:none; }
.dsh-agchat-history-note, .dsh-agchat-history-other { margin:0; font-size:11.5px; line-height:1.55; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-history-other { color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-history-body { display:flex; flex-direction:column; gap:8px; min-width:0; }
.dsh-agchat-history-status { font-size:12px; line-height:1.55; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-history-empty { font-size:12px; line-height:1.55; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-history-list { display:flex; flex-direction:column; gap:6px; overscroll-behavior:contain; list-style:none; margin:0; padding:0; }
.dsh-agchat-history-row { display:flex; align-items:center; gap:10px; min-width:0; padding:6px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background: var(--dsw-alias-bg-base); }
.dsh-agchat-history-row-continue { flex:none; }
.dsh-agchat-local-history { align-self:center; box-sizing:border-box; width:min(100%, 820px); gap:12px; padding:clamp(8px, 1.5vw, 14px) 0; border:0; border-radius:0; background:transparent; }
.dsh-agchat-local-history .dsh-agchat-history-title { margin:0; font-size:16px; }
.dsh-agchat-local-filter { display:flex; align-items:center; gap:8px; min-width:0; }
.dsh-agchat-local-filter input { height:36px; }
.dsh-agchat-local-summary { margin:0; color:var(--dsw-alias-label-secondary); font-size:11.5px; }
.dsh-agchat-local-row { display:flex; flex-direction:column; min-width:0; border:1px solid var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-card-fill); transition: border-color .15s ease, background .15s ease; }
.dsh-agchat-local-row:hover { border-color:var(--dsw-alias-border-l3); }
.dsh-agchat-local-row-main { display:flex; align-items:stretch; gap:2px; min-width:0; padding:3px; }
.dsh-agchat-local-open { flex:1 1 auto; display:flex; align-items:center; gap:10px; min-width:0; min-height:55px; padding:7px 8px; border:0; border-radius:7px; background:transparent; color:inherit; font:inherit; text-align:start; cursor:pointer; }
.dsh-agchat-local-open:hover:not(:disabled), .dsh-agchat-local-open:focus-visible, .dsh-agchat-local-row[data-opening="true"] .dsh-agchat-local-open { background:var(--dsw-alias-card-fill-hover); }
.dsh-agchat-local-open:disabled { cursor:default; }
.dsh-agchat-local-row:not([data-opening="true"]) .dsh-agchat-local-open:disabled { opacity:.58; }
.dsh-agchat-local-open:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:-2px; }
.dsh-agchat-local-mark { display:grid; flex:none; place-items:center; width:30px; height:30px; border-radius:8px; background:var(--dsw-alias-state-business-tertiary); color:var(--dsw-alias-state-business-primary); }
.dsh-agchat-local-copy { display:flex; flex:1 1 auto; flex-direction:column; gap:3px; min-width:0; }
.dsh-agchat-local-title { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; overflow-wrap:anywhere; font-size:13px; font-weight:650; line-height:1.4; }
.dsh-agchat-local-meta { display:flex; align-items:center; flex-wrap:wrap; gap:2px 7px; font-size:11px; line-height:1.4; color:var(--dsw-alias-label-secondary); }
.dsh-agchat-local-message-count { padding:1px 5px; border-radius:5px; background:var(--dsw-alias-markdown-tag); font-variant-numeric:tabular-nums; }
.dsh-agchat-local-view { display:flex; flex:none; align-items:center; gap:3px; color:var(--dsw-alias-label-secondary); font-size:11.5px; font-weight:600; }
.dsh-agchat-local-truncated { margin:0; font-size:11px; line-height:1.4; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-button.dsh-agchat-local-delete { display:grid; flex:none; align-self:center; place-items:center; min-width:36px; min-height:36px; padding:0; border-color:transparent; background:transparent; color:var(--dsw-alias-label-secondary); }
.dsh-agchat-local-delete:hover:not(:disabled), .dsh-agchat-local-delete[aria-expanded="true"], .dsh-agchat-local-confirm .dsh-agchat-local-danger { color:var(--dsw-alias-state-error-primary); }
.dsh-agchat-local-confirm { display:flex; align-items:center; flex-wrap:wrap; gap:6px; padding:8px; border-top:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-markdown-code-block-banner); border-radius:0 0 9px 9px; }
.dsh-agchat-local-confirm-text { flex:1 1 185px; min-width:0; font-size:11.5px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-local-confirm .dsh-agchat-local-danger { border-color:var(--dsw-alias-state-error-primary); }
@media (pointer:coarse) { .dsh-agchat-button.dsh-agchat-local-delete { min-width:44px; min-height:44px; } }
@media (max-width:480px) { .dsh-agchat-local-view span, .dsh-agchat-local-mark { display:none; } }
.dsh-agchat-viewing { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; }
.dsh-agchat-viewing .dsh-agchat-button { min-height:42px; min-width:0; padding:8px 16px; justify-content:center; text-align:center; border-radius:10px; font-size:13px; font-weight:600; }
.dsh-agchat-viewing .dsh-agchat-button:not([data-variant='primary']) { border-color:var(--dsw-alias-border-l3); }
.dsh-agchat-viewing .dsh-agchat-button[aria-disabled='true'] { opacity:.5; cursor:default; }
.dsh-agchat-history-action-note { flex:1 0 100%; text-align:end; font-size:11.5px; line-height:1.45; color:var(--dsw-alias-label-secondary); }
@container dsh-agchat-pane (max-width: 480px) {
  .dsh-agchat-viewing .dsh-agchat-button { flex:1 1 112px; padding-inline:8px; }
}
@media (max-width: 600px), (pointer: coarse) {
  .dsh-agchat-viewing .dsh-agchat-button { flex:1 1 112px; min-height:44px; padding-inline:8px; }
}
.dsh-agchat-resumed { border-left:2px solid var(--dsw-alias-state-business-primary); padding-left:10px; font-size:12px; line-height:1.55; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-chip-title { min-width:0; max-width:min(360px, 60vw); font-family:inherit; cursor:pointer; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-chip-title[data-open="true"] > svg { transform:rotate(180deg); }
.dsh-agchat-chip-title:hover, .dsh-agchat-chip-title[data-open="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-agchat-chip-title:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-chip-label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.dsh-agchat-session-popover { position:absolute; top:calc(100% + 6px); left:auto; right:0; z-index:30; display:flex; flex-direction:column; width:min(100%, 280px); max-height:min(70dvh, 440px); padding:4px; border:0; --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); border-radius:10px; background: var(--dsw-specific-menu); backdrop-filter: var(--dsw-menu-backdrop-filter); box-shadow: var(--dsw-elevation-prominent); --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); overflow:hidden; }
.dsh-agchat-session-popover[data-project-open='true'] { width:min(100%, 620px); }
.dsh-agchat-session-popover[data-history-preview='true'] { height:min(62dvh, 420px); }
.dsh-agchat-session-popover { box-sizing:border-box; container:dsh-agchat-sessions / inline-size; }
.dsh-agchat-session-popover:focus { outline:none; }
/* Secondary action menu under the More button: right-aligned, never wider
   than the content column, same surface tokens as the other popovers. */
.dsh-agchat-more { position:absolute; top:calc(100% + 6px); right:0; z-index:30; display:flex; flex-direction:column; gap:2px; min-width:184px; max-width:100%; padding:4px; border:0; border-radius:10px; background: var(--dsw-specific-menu); backdrop-filter: var(--dsw-menu-backdrop-filter); --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); box-shadow: var(--dsw-elevation-prominent); }
.dsh-agchat-more:focus { outline:none; }
.dsh-agchat-more-item { display:flex; align-items:center; gap:10px; width:100%; padding:8px 10px; border:0; border-radius:8px; background:transparent; color: var(--dsw-alias-label-primary); font:inherit; font-size:13px; line-height:18px; text-align:left; white-space:nowrap; cursor:pointer; transition: background .15s ease; }
.dsh-agchat-more-item svg { flex:none; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-more-item:hover:not(:disabled), .dsh-agchat-more-item:focus-visible { background: var(--dsw-alias-interactive-bg-hover); outline:none; }
.dsh-agchat-more-item:disabled { opacity:.5; cursor:default; }
.dsh-agchat-more-item[data-tone="danger"], .dsh-agchat-more-item[data-tone="danger"] svg { color: var(--dsw-alias-state-error-primary); }
body[data-ds-dark-theme] .dsh-agchat-more { --dsw-elevation-stroke-color: var(--dsw-alias-border-l3); }
.dsh-agchat-session-head { flex:none; display:flex; align-items:center; gap:6px; min-width:0; padding:4px 4px 2px; }
.dsh-agchat-session-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12px; font-weight:650; }
.dsh-agchat-session-panes { display:flex; flex:1 1 auto; min-height:0; min-width:0; }
.dsh-agchat-session-panes > .dsh-agchat-session-folders { flex:1 1 auto; min-width:0; overflow-y:auto; overscroll-behavior:contain; padding:4px; }
.dsh-agchat-session-popover[data-project-open='true'] .dsh-agchat-session-folders { flex:0 0 36%; }
.dsh-agchat-session-detail { flex:1 1 auto; min-width:0; min-height:0; display:flex; flex-direction:column; border-inline-start:1px solid var(--dsw-alias-border-l2); }
.dsh-agchat-session-detail-head { display:flex; align-items:center; gap:4px; min-width:0; padding:4px; }
.dsh-agchat-session-detail-head .dsh-agchat-session-title { margin:0 4px 0 0; }
.dsh-agchat-session-detail-head .dsh-agchat-session-title:focus { outline:none; }
.dsh-agchat-session-back svg { transform:rotate(90deg); }
.dsh-agchat-session-actions { flex:none; padding:4px 4px 6px; border-bottom:1px solid var(--dsw-alias-border-l2); }
.dsh-agchat-session-confirm { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:4px; margin-block-start:4px; }
@container dsh-agchat-sessions (max-width: 449px) {
  .dsh-agchat-session-popover[data-project-open='true'] .dsh-agchat-session-folders { display:none; }
  .dsh-agchat-session-detail { border-inline-start:0; }
}
.dsh-agchat-session-body { flex:1 1 auto; min-height:0; overflow-y:auto; overscroll-behavior:contain; padding:4px; }
.dsh-agchat-session-panes[hidden] { display:none; }
.dsh-agchat-session-preview { flex:1 1 auto; min-height:0; display:flex; flex-direction:column; }
.dsh-agchat-session-preview .dsh-agchat-scroll { padding:10px; }
.dsh-agchat-session-preview .dsh-agchat-scroll > * { flex-shrink:0; }
.dsh-agchat-session-preview-footer { flex:none; display:flex; flex-direction:column; gap:6px; padding:8px 6px 4px; border-top:1px solid var(--dsw-alias-border-l2); }
.dsh-agchat-session-preview-mark { flex:none; font-size:11px; color:var(--dsw-alias-label-tertiary); }
.dsh-agchat-session-new { width:100%; display:flex; align-items:center; gap:8px; padding:8px 10px; border:1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-primary-hover); color: var(--dsw-alias-label-primary); font:inherit; text-align:left; cursor:pointer; }
.dsh-agchat-session-new:hover:not(:disabled) { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-session-new:disabled { opacity:.5; cursor:default; }
.dsh-agchat-session-new:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-session-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:2px; min-width:0; }
.dsh-agchat-session-item { width:100%; min-width:0; display:flex; align-items:center; gap:8px; padding:7px 8px; border:0; border-radius:var(--dsw-radius-sm); background:transparent; color:var(--dsw-alias-label-primary); font:inherit; text-align:start; cursor:pointer; }
.dsh-agchat-session-item:hover:not(:disabled), .dsh-agchat-session-item[data-active="true"] { background:var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-session-item:disabled { opacity:.5; cursor:default; }
.dsh-agchat-session-item[data-active="true"]:disabled { opacity:1; }
.dsh-agchat-session-item:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:-2px; }
.dsh-agchat-session-item-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:13px; line-height:18px; }
.dsh-agchat-session-project > svg:last-child { transform:rotate(-90deg); }
.dsh-agchat-session-project[aria-expanded="true"] { background:var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-session-project[data-selected="true"] > svg:first-child { color:var(--dsw-alias-state-business-primary); }
.dsh-agchat-session-item-meta { flex:0 1 auto; min-width:0; max-width:40%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; line-height:15px; color:var(--dsw-alias-label-tertiary); }
.dsh-agchat-session-note { margin:0; padding:2px 4px; font-size:11px; line-height:1.45; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-status.dsh-agchat-diag-trigger { font-family:inherit; cursor:pointer; }
.dsh-agchat-diag { position:absolute; top:calc(100% + 6px); left:0; z-index:30; display:flex; flex-direction:column; width:min(420px, 100%); max-height:min(76dvh, 560px); box-sizing:border-box; padding:0; border:0; --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); border-radius:var(--dsw-radius-lg, 12px); background: var(--dsw-specific-menu); backdrop-filter: var(--dsw-menu-backdrop-filter); box-shadow: var(--dsw-elevation-prominent); --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); overflow:hidden; }
.dsh-agchat-diag:focus { outline:none; }
.dsh-agchat-diag-head { flex:none; display:flex; align-items:center; gap:8px; min-width:0; padding:8px 12px; border-bottom:1px solid var(--dsw-alias-border-l2); }
.dsh-agchat-diag-head > svg { flex:none; color:var(--dsw-alias-label-secondary); }
.dsh-agchat-diag-title { flex:1 1 auto; min-width:0; margin:0; font-size:14px; line-height:20px; font-weight:650; color:var(--dsw-alias-label-primary); }
.dsh-agchat-diag-body { flex:1 1 auto; min-height:0; overflow-y:auto; overscroll-behavior:contain; padding:12px; display:flex; flex-direction:column; gap:14px; }
.dsh-agchat-diag-body:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:-2px; }
.dsh-agchat-diag-section { flex:none; display:flex; flex-direction:column; gap:8px; min-width:0; }
.dsh-agchat-diag-section-head { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px 10px; min-width:0; }
.dsh-agchat-diag-section-title { margin:0; font-size:12px; line-height:17px; font-weight:650; color:var(--dsw-alias-label-primary); }
.dsh-agchat-diag-card { min-width:0; padding:9px 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-card-fill); }
.dsh-agchat-diag-card-head { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:4px 8px; margin:0 0 8px; font-size:12px; font-weight:600; line-height:17px; color:var(--dsw-alias-label-primary); }
.dsh-agchat-diag-badge { padding:1px 6px; border-radius:999px; background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-secondary); font-size:11px; line-height:16px; font-weight:500; }
.dsh-agchat-diag-badge[data-alive='true'] { color:var(--dsw-alias-state-success-primary); }
.dsh-agchat-diag-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 108px), 1fr)); gap:8px 12px; margin:0; }
.dsh-agchat-diag-grid[data-columns='2'] { grid-template-columns:repeat(auto-fit, minmax(min(100%, 125px), 1fr)); }
.dsh-agchat-diag-row { display:flex; flex-direction:column; gap:2px; min-width:0; }
.dsh-agchat-diag-row[data-wide='true'] { grid-column:1 / -1; }
.dsh-agchat-diag-label { font-size:11px; line-height:15px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-diag-value { margin:0; font-size:12px; line-height:17px; font-weight:550; font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.dsh-agchat-diag-link { color: var(--dsw-alias-state-business-primary); text-decoration:underline; text-underline-offset:2px; border-radius:3px; }
.dsh-agchat-diag-link:hover { opacity:.85; }
.dsh-agchat-diag-link:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.dsh-agchat-diag-status { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:8px; font-size:12px; line-height:1.5; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-diag-error { color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-cli-update { display:flex; flex-direction:column; gap:6px; margin-top:8px; padding-top:8px; border-top:1px solid var(--dsw-alias-border-l2); }
.dsh-agchat-cli-update-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px 8px; min-width:0; }
.dsh-agchat-cli-update-text { flex:1 1 140px; min-width:0; font-size:11px; line-height:15px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-cli-update-text[data-tone="available"] { color:var(--dsw-alias-state-business-primary); font-weight:550; }
.dsh-agchat-cli-update-text[data-tone="updated"] { color:var(--dsw-alias-state-success-primary); font-weight:550; }
.dsh-agchat-cli-update-text[data-tone="error"] { color:var(--dsw-alias-state-error-primary); }
.dsh-agchat-cli-update-actions { display:flex; align-items:center; flex-wrap:wrap; gap:6px; flex:none; }
.dsh-agchat-cli-update-btn { flex:none; display:inline-flex; align-items:center; gap:5px; min-height:26px; padding:2px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm, 6px); background:var(--dsw-alias-card-fill); color:var(--dsw-alias-label-primary); font:inherit; font-size:11px; line-height:16px; cursor:pointer; }
.dsh-agchat-cli-update-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-cli-update-btn:disabled { opacity:.5; cursor:default; }
.dsh-agchat-cli-update-btn:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-cli-update-btn[data-variant="primary"] { border-color:transparent; background:var(--dsw-alias-button-primary-fill); color:var(--dsw-alias-label-primary-foreground); }
.dsh-agchat-cli-update-btn[data-variant="primary"]:hover:not(:disabled) { opacity:.9; }
.dsh-agchat-cli-update-note { font-size:11px; line-height:15px; color:var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
.dsh-agchat-subagents-count { font-size:11px; line-height:15px; color: var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; }
.dsh-agchat-subagents-empty { font-size:11.5px; line-height:16px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-subagents-list { display:flex; flex-direction:column; gap:4px; min-width:0; }
.dsh-agchat-subagent { display:flex; flex-direction:column; gap:2px; min-width:0; padding:5px 6px; border:1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xs); }
.dsh-agchat-subagent[data-state="running"] { border-color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-subagent[data-state="stuck"] { border-color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-subagent[data-state="failed"] { border-color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-subagent-head { display:flex; align-items:baseline; gap:6px; min-width:0; }
.dsh-agchat-subagent-role { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12px; font-weight:600; line-height:16px; color: var(--dsw-alias-label-primary); }
.dsh-agchat-subagent-count { flex:none; font-size:11px; line-height:16px; color: var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; }
.dsh-agchat-subagent-state { flex:none; font-size:11px; line-height:16px; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-subagent[data-state="running"] .dsh-agchat-subagent-state { color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-subagent[data-state="stuck"] .dsh-agchat-subagent-state { color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-subagent[data-state="failed"] .dsh-agchat-subagent-state { color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-subagent-prompt { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; line-height:15px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-subagent-meta { display:flex; gap:8px; flex-wrap:wrap; font-size:10.5px; line-height:14px; color: var(--dsw-alias-label-tertiary); font-variant-numeric:tabular-nums; }
.dsh-agchat-subagent[data-state="requires_action"] { border-color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-subagent[data-state="requires_action"] .dsh-agchat-subagent-state { color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-subagent[data-state="cancelling"] { border-color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-subagent[data-state="cancelled"] .dsh-agchat-subagent-state { color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-subagent-cancel { align-self:flex-start; flex:none; min-height:20px; padding:1px 7px; border:1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xs); background:transparent; color: var(--dsw-alias-state-error-primary); font:inherit; font-size:11px; line-height:16px; cursor:pointer; }
.dsh-agchat-subagent-cancel:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-subagent-cancel:disabled { opacity:.55; cursor:default; }
.dsh-agchat-subagent-cancel:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-subagent-messages { display:flex; flex-direction:column; gap:3px; min-width:0; margin-top:2px; padding-top:5px; border-top:1px solid var(--dsw-alias-border-l2); }
.dsh-agchat-subagent-messages-title { font-size:10.5px; line-height:14px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-subagent-message { display:flex; flex-direction:column; gap:1px; min-width:0; }
.dsh-agchat-subagent-message-route { font-size:10.5px; line-height:14px; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-subagent-message[data-direction="outgoing"] .dsh-agchat-subagent-message-route { color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-subagent-message-text { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; line-height:15px; color: var(--dsw-alias-label-primary); }
.dsh-agchat-subagent-message-more { font-size:10.5px; line-height:14px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-subagents-more { font-size:10.5px; line-height:14px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-subagents-note { font-size:10.5px; line-height:14px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-usage-refresh { flex:none; display:inline-flex; align-items:center; gap:5px; min-height:26px; padding:2px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm, 6px); background:var(--dsw-alias-card-fill); color:var(--dsw-alias-label-primary); font:inherit; font-size:11px; line-height:16px; cursor:pointer; }
.dsh-agchat-usage-refresh:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-usage-refresh:disabled { opacity:.5; cursor:default; }
.dsh-agchat-usage-refresh:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-usage-groups { display:flex; flex-direction:column; gap:6px; min-width:0; }
.dsh-agchat-usage-group-name { margin:0 0 8px; font-size:12px; font-weight:600; line-height:17px; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.dsh-agchat-usage-meters { display:grid; gap:8px; grid-template-columns:repeat(auto-fit, minmax(min(100%, 136px), 1fr)); min-width:0; }
.dsh-agchat-usage-meter { display:flex; align-items:center; gap:8px; min-width:0; padding:6px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm, 6px); }
.dsh-agchat-ring { flex:none; width:28px; height:28px; }
.dsh-agchat-ring-track { fill:none; stroke: var(--dsw-alias-border-l3); stroke-width:4; }
.dsh-agchat-ring-arc { fill:none; stroke: var(--dsw-alias-state-business-primary); stroke-width:4; stroke-linecap:round; transition: stroke-dasharray .18s ease; }
.dsh-agchat-ring-arc[data-tone="warn"] { stroke: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-ring-arc[data-tone="danger"] { stroke: var(--dsw-alias-state-error-primary); }
.dsh-agchat-usage-meter-text { display:flex; flex-direction:column; gap:1px; min-width:0; }
.dsh-agchat-usage-meter-label { font-size:11px; line-height:15px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-usage-meter-value { font-size:16px; line-height:20px; font-weight:650; font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.dsh-agchat-usage-meter-reset { font-size:10.5px; line-height:14px; color: var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
.dsh-agchat-usage-meter-previous { font-size:11.5px; line-height:16px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-usage-meter[data-tone="warn"] .dsh-agchat-usage-meter-value { color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-usage-meter[data-tone="danger"] .dsh-agchat-usage-meter-value { color: var(--dsw-alias-state-error-primary); }
.dsh-agchat-usage-stale { font-size:11px; line-height:15px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-usage-empty { font-size:11.5px; line-height:16px; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-usage-error { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:11px; line-height:1.4; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-handoff-confirm { display:flex; align-items:center; gap:8px; flex-wrap:wrap; min-width:0; margin:0 var(--dsh-agchat-safe-right) 8px var(--dsh-agchat-safe-left); padding:8px 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:10px; background: var(--dsw-alias-card-fill); font-size:12px; line-height:1.5; }
.dsh-agchat-handoff-confirm-text { flex:1 1 220px; min-width:0; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-handoff { display:flex; flex-direction:column; gap:6px; min-width:0; margin:0 var(--dsh-agchat-safe-right) 8px var(--dsh-agchat-safe-left); padding:8px 10px; border:1px solid var(--dsw-alias-state-business-primary); border-radius:10px; background: var(--dsw-alias-card-fill); }
.dsh-agchat-handoff:focus { outline:none; }
.dsh-agchat-handoff-head { display:flex; align-items:center; gap:6px; min-width:0; }
.dsh-agchat-handoff-title { flex:1 1 auto; min-width:0; font-size:12.5px; font-weight:650; }
.dsh-agchat-handoff-command { display:flex; align-items:flex-start; gap:8px; min-width:0; }
.dsh-agchat-handoff-code { flex:1 1 auto; min-width:0; margin:0; padding:6px 8px; border-radius:8px; background: var(--dsw-alias-markdown-code-block); font-family: var(--ds-font-family-code, monospace); font-size:12px; line-height:1.5; white-space:pre-wrap; overflow-wrap:anywhere; user-select:all; }
.dsh-agchat-handoff-guide { margin:0; font-size:11.5px; line-height:1.5; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-composer { position:relative; flex:none; min-width:0; max-width:100%; border-top:0; background: transparent; padding:10px var(--dsh-agchat-safe-right) max(12px, env(safe-area-inset-bottom, 0px), var(--dsh-agchat-keyboard-inset, 0px)) var(--dsh-agchat-safe-left); display:flex; flex-direction:column; gap:8px; }
.dsh-agchat:not([data-surface='right']) .dsh-agchat-composer > :not(.dsh-agchat-scroll-bottom):not(.dsh-agchat-lightbox) { width:100%; max-width:min(var(--dsh-chat-content-width, 760px), 100%); margin-inline:auto; }
.dsh-agchat-card { position:relative; display:flex; flex-direction:column; gap:6px; min-width:0; max-width:100%; padding:10px 10px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:16px; background: var(--dsw-alias-bg-base); --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); transition: border-color .15s ease, box-shadow .15s ease; }
.dsh-agchat:not([data-surface='right']) .dsh-agchat-card { padding:12px 12px 10px; border-radius:20px; border-color: var(--dsw-alias-border-l2); background: var(--dsw-specific-input-major); box-shadow: var(--dsw-shadow-lv2); }
.dsh-agchat:not([data-surface='right']) .dsh-agchat-card:hover:not(:focus-within) { border-color: var(--dsw-alias-border-l3); }
.dsh-agchat[data-surface='right'] .dsh-agchat-card { background: var(--dsw-specific-input-major); border-color: var(--dsw-alias-border-l2); }
.dsh-agchat-card:focus-within { box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-menu { position:absolute; z-index:20; left:0; right:0; bottom:calc(100% + 6px); display:flex; flex-direction:column; max-height:min(340px, 52vh); max-height:min(340px, 52dvh); max-height:min(340px, 52dvh, var(--dsh-agchat-menu-room, 52dvh)); padding:4px; border:0; --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); border-radius:10px; background: var(--dsw-specific-menu); backdrop-filter: var(--dsw-menu-backdrop-filter); box-shadow: var(--dsw-elevation-prominent); --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); overflow:hidden; }
.dsh-agchat-menu[data-pane="mode"] { left:auto; right:0; width:min(280px, 100%); }
.dsh-agchat-menu[data-pane="session"]:not([data-sheet="true"]) { left:auto; right:0; width:min(340px, 100%); box-sizing:border-box; }
.dsh-agchat-menu[data-sheet='true'] { position:fixed; z-index:40; top:var(--dsh-agchat-sheet-top, 0px); left:max(var(--dsh-agchat-sheet-left, 0px), env(safe-area-inset-left, 0px)); right:max(var(--dsh-agchat-sheet-right, 0px), env(safe-area-inset-right, 0px)); bottom:auto; width:auto; background: var(--dsw-alias-bg-base); backdrop-filter:none; box-shadow:none; height:var(--dsh-agchat-sheet-height, 100dvh); max-height:none; border-radius:0; padding-top:max(0px, env(safe-area-inset-top, 0px) - var(--dsh-agchat-sheet-top, 0px)); padding-bottom:max(0px, env(safe-area-inset-bottom, 0px) - var(--dsh-agchat-keyboard-inset, 0px)); }
.dsh-agchat-menu:focus { outline:none; }
.dsh-agchat-menu-head { flex:none; display:flex; align-items:center; gap:6px; min-width:0; padding:4px 4px 2px; }
.dsh-agchat-menu-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12px; font-weight:650; }
.dsh-agchat-menu-filter { flex:none; display:flex; min-width:0; padding:0 4px 4px; border-bottom:1px solid var(--dsw-alias-border-l2); }
.dsh-agchat-menu-filter .dsh-agchat-menu-search { width:100%; }
.dsh-agchat-menu-search { flex:1 1 auto; min-width:0; padding:4px 8px; border-radius:7px; border:1px solid var(--dsw-alias-border-l2); background: var(--dsw-specific-input-major); color: var(--dsw-alias-label-primary); font: inherit; font-size:12px; line-height:18px; }
.dsh-agchat-menu-search:disabled { opacity:.6; }
.dsh-agchat-menu-search:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-menu-icon { flex:none; display:inline-flex; align-items:center; justify-content:center; width:24px; height:24px; padding:0; border-radius:6px; border:1px solid transparent; background:transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size:14px; line-height:1; cursor:pointer; }
.dsh-agchat-menu-icon:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-menu-icon:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-menu-body { flex:1 1 auto; min-width:0; min-height:0; overflow-y:auto; overscroll-behavior:contain; -webkit-overflow-scrolling:touch; padding:0; }
.dsh-agchat-menu-status { padding:10px; font-size:12px; line-height:1.55; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-menu-group { padding:0; }
.dsh-agchat-menu-group-label { padding:6px 8px; font-size:11px; line-height:15px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-menu-group-tag { flex:none; max-width:40%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; padding:0 4px; border-radius:3px; background: var(--dsw-alias-markdown-tag); color: var(--dsw-alias-label-tertiary); font-size:10px; line-height:14px; }
.dsh-agchat-menu-row { display:flex; align-items:center; gap:6px; min-width:0; min-height:34px; padding:5px 7px; border-radius: var(--dsw-radius-md); color: var(--dsw-alias-label-primary); font-size:13px; line-height:18px; cursor:pointer; }
.dsh-agchat-menu-row--active { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-menu-row--disabled { opacity:.55; cursor:default; }
.dsh-agchat-menu-row-icon { display:inline-flex; flex:none; width:14px; height:14px; align-items:center; justify-content:center; color: var(--dsw-alias-menu-icon); }
.dsh-agchat-menu-row-main { display:flex; flex-direction:column; gap:1px; flex:1 1 auto; min-width:0; }
.dsh-agchat-menu-row-top { display:flex; align-items:baseline; gap:8px; min-width:0; }
.dsh-agchat-menu-name { flex:none; min-width:0; max-width:62%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:13px; line-height:18px; font-weight:400; }
.dsh-agchat-menu-name--command { font-family: var(--ds-font-family-code, monospace); font-size:12px; line-height:18px; font-weight:600; }
.dsh-agchat-menu-name--action, .dsh-agchat-menu-name--choice { max-width:100%; }
.dsh-agchat-menu-hint { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12px; line-height:18px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-menu-desc { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12px; line-height:18px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-menu-chevron { flex:none; color: var(--dsw-alias-label-tertiary); font-size:14px; line-height:1; }
.dsh-agchat-menu-check { flex:0 0 14px; display:grid; place-items:center; color: var(--dsw-alias-label-primary); }
.dsh-agchat-menu-check svg { width:14px; height:14px; }
.dsh-agchat-add { display:grid; place-items:center; flex:none; width:32px; height:32px; padding:0; border:none; border-radius:999px; background: var(--dsw-specific-selector); color: var(--dsw-alias-label-primary); cursor:pointer; }
@media (hover:hover) {
  .dsh-agchat-add:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-solid); }
  .dsh-agchat-model:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
}
.dsh-agchat-add[data-open="true"] { background: var(--dsw-alias-interactive-bg-hover-solid); }
.dsh-agchat-add:disabled { opacity:.5; cursor:default; }
.dsh-agchat-add:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-model { display:flex; align-items:center; gap:2px; flex:0 1 auto; min-width:0; max-width:min(360px, 100%); height:28px; padding:0 5px 0 8px; border:none; border-radius: var(--dsw-radius-sm); background:transparent; color: var(--dsw-alias-label-secondary); font:inherit; font-size:13px; line-height:20px; font-weight:400; cursor:pointer; }
.dsh-agchat-model:disabled { color: var(--dsw-alias-label-dimmed); cursor:default; }
.dsh-agchat-model:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.dsh-agchat-model-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsh-agchat-config-pickers { display:flex; align-items:center; gap:3px; flex:0 1 auto; min-width:0; max-width:100%; }
.dsh-agchat-config-pickers .dsh-agchat-model { background:var(--dsw-alias-card-fill); }
.dsh-agchat-config-pickers .dsh-agchat-model:is(:hover:not(:disabled),[data-open='true']) { background:var(--dsw-alias-interactive-bg-hover-solid); }
.dsh-agchat-config-pickers .dsh-agchat-model[data-picker='effort'] { flex:0 0 auto; max-width:min(150px, 65%); }
.dsh-agchat-config-pickers .dsh-agchat-model[data-picker='effort']:only-of-type { max-width:100%; }
@media (max-width:600px) { .dsh-agchat-config-pickers .dsh-agchat-pending-tag { display:none; } }
@container dsh-agchat-pane (max-width:480px) { .dsh-agchat-config-pickers .dsh-agchat-pending-tag { display:none; } }
.dsh-agchat-model-chevron { flex:none; color: var(--dsw-alias-label-caption); transition: transform .12s; }
.dsh-agchat-model-chevron[data-open="true"] { transform: rotate(180deg); }
.dsh-agchat-mode { display:flex; align-items:center; gap:3px; flex:none; height:28px; padding:0 5px 0 6px; border:none; border-radius: var(--dsw-radius-sm); background:transparent; color: var(--dsw-alias-label-secondary); font:inherit; font-size:13px; line-height:20px; font-weight:400; cursor:pointer; }
@media (hover:hover) {
  .dsh-agchat-mode:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
}
.dsh-agchat-mode:disabled { color: var(--dsw-alias-label-dimmed); cursor:default; }
.dsh-agchat-mode:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.dsh-agchat-mode-icon { display:inline-flex; align-items:center; justify-content:center; flex:none; }
.dsh-agchat-mode-chevron { display:inline-flex; align-items:center; flex:none; color: var(--dsw-alias-label-caption); transition: transform .12s; }
.dsh-agchat-mode-chevron[data-open="true"] { transform: rotate(180deg); }
.dsh-agchat-mode[data-warn="true"] { color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-model[data-pending="true"], .dsh-agchat-mode[data-pending="true"] { color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-pending-tag { flex:none; padding:0 5px; border-radius:999px; background: var(--dsw-alias-state-business-tertiary); color: var(--dsw-alias-state-business-primary); font-size:10px; line-height:16px; font-weight:500; white-space:nowrap; }
.dsh-agchat-menu-note { flex:none; padding:4px 4px 0; font-size:11px; line-height:1.5; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-menu-option-desc { flex:none; padding:2px 4px 0; font-size:11px; line-height:1.5; color: var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
.dsh-agchat-input { display:block; width:100%; min-width:0; max-width:100%; margin:0; padding:0; border:0; outline:none; resize:none; background:transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size:14px; line-height:22px; min-height:44px; max-height:120px; }
.dsh-agchat-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-toolbar { display:flex; align-items:center; gap:4px; flex-wrap:nowrap; min-width:0; max-width:100%; }
.dsh-agchat-composer-hint { flex:0 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; line-height:16px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-send { display:grid; place-items:center; flex:none; width:28px; height:28px; padding:0; border:none; border-radius:999px; background: var(--dsw-alias-button-info-fill); color: var(--dsw-alias-label-on-color); cursor:pointer; }
.dsh-agchat-send svg { width:14px; height:14px; }
.dsh-agchat-send:hover:not(:disabled) { background: var(--dsw-alias-button-info-hover); }
.dsh-agchat-send:disabled { opacity:.5; cursor:default; }
.dsh-agchat-send:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-send-group { display:flex; align-items:center; gap:6px; flex:none; }
.dsh-agchat-queue { background: var(--dsw-alias-state-business-tertiary); color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-queue:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-queued { display:flex; align-items:center; flex-wrap:wrap; gap:4px 8px; min-width:0; max-width:100%; padding:5px 8px 5px 10px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background: var(--dsw-alias-card-fill); font-size:11.5px; line-height:1.4; color: var(--dsw-alias-label-secondary); }
.dsh-agchat-queued[data-status="held"] { border-color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-queued-main { display:flex; flex-direction:column; gap:1px; min-width:0; flex:1 1 200px; }
.dsh-agchat-queued-label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-queued[data-status="held"] .dsh-agchat-queued-label { color: var(--dsw-alias-state-warn-primary); white-space:normal; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; }
.dsh-agchat-queued-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color: var(--dsw-alias-label-primary); }
.dsh-agchat-queued-count { flex:none; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-queued button { flex:none; }
.dsh-agchat-queued[data-editing="true"] { align-items:flex-start; }
.dsh-agchat-queued-edit { flex:1 1 240px; }
.dsh-agchat-queued-input { display:block; width:100%; min-width:0; max-width:100%; min-height:44px; max-height:140px; padding:6px 8px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font:inherit; font-size:12.5px; line-height:1.45; resize:vertical; }
.dsh-agchat-queued-input:focus-visible { outline:none; border-color: var(--dsw-alias-state-business-primary); box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-queued-save:not(:disabled) { border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-idle-session { display:flex; align-items:center; gap:8px; flex-wrap:wrap; min-width:0; max-width:100%; padding:7px 10px; border:1px solid var(--dsw-alias-state-warn-primary); border-inline-start-width:3px; border-radius:10px; background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-primary); font-size:11.5px; line-height:1.45; }
.dsh-agchat-idle-session-badge { flex:none; font-size:11px; font-weight:650; color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-idle-session-text { flex:1 1 200px; min-width:0; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-agchat-idle-session button { flex:none; }
.dsh-agchat-card[data-suspended="true"] { border-color: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-card[data-dragging="true"] { border-color: var(--dsw-alias-state-business-primary); }
.dsh-agchat-drop-hint { position:absolute; inset:0; z-index:2; display:flex; align-items:center; justify-content:center; padding:12px; border:2px dashed var(--dsw-alias-state-business-primary); border-radius:16px; background: var(--dsw-alias-bg-base); opacity:.95; color: var(--dsw-alias-state-business-primary); font-size:12.5px; font-weight:600; pointer-events:none; }
.dsh-agchat-composer-dock { position:relative; display:flex; align-items:center; justify-content:center; flex-wrap:nowrap; gap:12px; min-width:0; max-width:100%; padding-top:2px; }
.dsh-agchat-stat-anchor { display:inline-flex; min-width:0; font-size:12px; line-height:18px; }
.dsh-agchat-stat-pill { box-sizing:border-box; display:inline-flex; align-items:center; gap:6px; max-width:100%; padding:1px 8px; border:0; border-radius:var(--dsw-radius-sm, 6px); background:transparent; color: var(--dsw-alias-label-tertiary); font:inherit; font-variant-numeric:tabular-nums; line-height:inherit; white-space:nowrap; }
.dsh-agchat-stat-pill svg { flex:none; width:14px; height:14px; }
button.dsh-agchat-stat-pill { cursor:pointer; transition: background .15s ease, color .15s ease; }
button.dsh-agchat-stat-pill:hover, button.dsh-agchat-stat-pill[aria-expanded="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
button.dsh-agchat-stat-pill:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-stat-label { min-width:0; overflow:hidden; text-overflow:ellipsis; }
.dsh-agchat-stat-sep { color: var(--dsw-alias-separator-primary, var(--dsw-alias-border-l3)); margin:0 5px; }
.dsh-agchat-composer-context { display:inline-flex; align-items:center; gap:5px; flex:none; min-width:0; font-size:12px; line-height:18px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dsh-agchat-composer-context-text { min-width:0; white-space:nowrap; }
.dsh-agchat-context-ring { flex:none; width:14px; height:14px; overflow:visible; }
.dsh-agchat-context-ring-track { fill:none; stroke: var(--dsw-alias-border-l3); stroke-width:2; }
.dsh-agchat-context-ring-arc { fill:none; stroke: var(--dsw-alias-label-tertiary); stroke-width:2; stroke-linecap:round; transition: stroke-dasharray .18s ease; }
.dsh-agchat-context-ring-arc[data-tone="warn"] { stroke: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-context-ring-arc[data-tone="danger"] { stroke: var(--dsw-alias-state-error-primary); }
.dsh-agchat-stat-panel { position:absolute; left:50%; bottom:calc(100% + 8px); transform:translateX(-50%); z-index:30; box-sizing:border-box; width:max-content; min-width:min(264px, 100%); max-width:min(360px, 100%); max-height:min(320px, 60dvh); overflow-x:hidden; overflow-y:auto; padding:14px 16px; border:0; border-radius:var(--dsw-radius-lg, 12px); --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); background: var(--dsw-specific-menu); backdrop-filter: var(--dsw-menu-backdrop-filter); box-shadow: var(--dsw-elevation-prominent); font-size:12px; line-height:18px; color: var(--dsw-alias-label-secondary); cursor:default; }
.dsh-agchat-stat-head { display:flex; align-items:center; justify-content:space-between; gap:16px; margin-bottom:8px; color: var(--dsw-alias-label-primary); font-weight:500; }
.dsh-agchat-stat-title { display:inline-flex; align-items:center; gap:6px; min-width:0; }
.dsh-agchat-stat-title svg { flex:none; width:14px; height:14px; }
.dsh-agchat-stat-value { font-variant-numeric:tabular-nums; white-space:nowrap; }
.dsh-agchat-stat-rule { margin-bottom:10px; border-top:0.5px solid var(--dsw-alias-border-l2); }
.dsh-agchat-stat-details { display:grid; grid-template-columns:minmax(76px, auto) minmax(0, 1fr); gap:6px 16px; margin:0; color: var(--dsw-alias-label-tertiary); }
.dsh-agchat-stat-details dt, .dsh-agchat-stat-details dd { min-width:0; margin:0; }
.dsh-agchat-stat-details dd { color: var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; text-align:right; }
.dsh-agchat-context-bar { display:flex; margin:10px 0 2px; height:4px; border-radius:999px; background: var(--dsw-alias-interactive-bg-hover); overflow:hidden; }
.dsh-agchat-context-bar-fill { height:100%; border-radius:999px; background: var(--dsw-alias-label-secondary); transition:width .18s ease; }
.dsh-agchat-context-bar-fill[data-tone="warn"] { background: var(--dsw-alias-state-warn-primary); }
.dsh-agchat-context-bar-fill[data-tone="danger"] { background: var(--dsw-alias-state-error-primary); }
.dsh-agchat-turn-nav { position:absolute; z-index:15; inset:auto auto 10px var(--dsh-agchat-safe-left); display:flex; align-items:center; }
.dsh-agchat-turn-trigger { display:grid; place-items:center; width:36px; height:36px; padding:0; border:0; border-radius:999px; background:var(--dsw-specific-menu); color:var(--dsw-alias-label-primary); box-shadow:var(--dsw-elevation-prominent); cursor:pointer; }
.dsh-agchat-turn-trigger:hover { background:var(--dsw-alias-interactive-bg-hover-solid); }
.dsh-agchat-turn-trigger:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:2px; }
.dsh-agchat-turn-panel, .dsh-agchat-turn-preview { --dsw-elevation-stroke-color:var(--dsw-alias-border-l1); background:var(--dsw-specific-menu); backdrop-filter:var(--dsw-menu-backdrop-filter); border-radius:10px; box-shadow:var(--dsw-elevation-prominent); }
.dsh-agchat-turn-panel { position:absolute; inset:auto auto calc(100% + 6px) 0; display:flex; flex-direction:column; width:min(300px, calc(100cqw - var(--dsh-agchat-safe-left) - var(--dsh-agchat-safe-right))); max-height:min(340px, max(0px, calc(100cqh - 62px))); padding:4px; box-sizing:border-box; overflow:hidden; }
.dsh-agchat-turn-list { min-height:0; overflow:auto; overscroll-behavior:contain; padding:4px; }
.dsh-agchat-turn-list:focus { outline:none; }
.dsh-agchat-turn-marks, .dsh-agchat-turn-preview { display:none; }
.dsh-agchat-scroll:focus-visible, .dsh-agchat-row[data-kind='user'][id]:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:-2px; }
@media (pointer:fine) {
@container dsh-agchat-reading (min-width: 560px) and (min-height: 170px) {
  .dsh-agchat-turn-nav { inset:50% auto auto var(--dsh-agchat-safe-left); transform:translateY(-50%); }
  .dsh-agchat-turn-trigger, .dsh-agchat-turn-panel { display:none; }
  .dsh-agchat-turn-marks { display:flex; flex-direction:column; max-height:min(260px, 72cqh); overflow:auto; overscroll-behavior:contain; scrollbar-width:none; }
  .dsh-agchat-turn-mark { flex:none; display:flex; align-items:center; justify-content:center; width:32px; height:24px; padding:0; border:0; border-radius:4px; background:transparent; color:var(--dsw-alias-label-tertiary); cursor:pointer; }
  .dsh-agchat-turn-mark::before { content:''; width:13px; height:2px; border-radius:2px; background:currentColor; }
  .dsh-agchat-turn-mark:is(:hover, :focus-visible, [aria-current='true']) { color:var(--dsw-alias-label-primary); }
  .dsh-agchat-turn-mark[aria-current='true']::before { width:24px; }
  .dsh-agchat-turn-mark:focus-visible { outline:2px solid var(--dsw-focus-ring-color); outline-offset:-2px; }
  .dsh-agchat-turn-preview { position:absolute; inset:50% auto auto calc(100% + 8px); transform:translateY(-50%); display:flex; flex-direction:column; gap:4px; width:clamp(180px, 40cqw, 320px); padding:10px 12px; font-size:12px; line-height:1.45; color:var(--dsw-alias-label-secondary); pointer-events:none; }
  .dsh-agchat-turn-preview strong { color:var(--dsw-alias-label-primary); }
  .dsh-agchat-turn-preview > * { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:3; overflow:hidden; overflow-wrap:anywhere; }
}
@container dsh-agchat-reading (560px <= width < 880px) and (min-height: 170px) {
  /* Leave room for the rail before scrolling, so text never reflows when it appears. */
  .dsh-agchat-reading-pane[data-turns='true'] .dsh-agchat-scroll { padding-left:calc(var(--dsh-agchat-safe-left) + 40px); }
}
@container dsh-agchat-reading (min-width: 880px) and (min-height: 170px) {
  .dsh-agchat:not([data-surface='right']) .dsh-agchat-turn-nav { left:max(var(--dsh-agchat-safe-left), calc((100cqw - min(760px, var(--dsh-chat-content-width, 760px))) / 2 - 42px)); }
  .dsh-agchat[data-surface='right'] .dsh-agchat-reading-pane[data-turns='true'] .dsh-agchat-scroll { padding-left:calc(var(--dsh-agchat-safe-left) + 40px); }
}
}
@media (pointer:coarse) {
  .dsh-agchat-turn-trigger { width:44px; height:44px; }
}
.dsh-agchat-scroll-bottom { position:absolute; right:var(--dsh-agchat-safe-right); bottom:calc(100% + 10px); z-index:15; display:inline-flex; align-items:center; justify-content:center; width:32px; height:32px; padding:0; border:0; --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); border-radius:999px; background: var(--dsw-specific-menu); backdrop-filter: var(--dsw-menu-backdrop-filter); color: var(--dsw-alias-label-primary); box-shadow: var(--dsw-elevation-prominent); cursor:pointer; transition: background .15s ease; }
.dsh-agchat:not([data-surface='right']) .dsh-agchat-scroll-bottom { right:max(var(--dsh-agchat-safe-right), calc((100% - min(var(--dsh-chat-content-width, 760px), 100% - var(--dsh-agchat-safe-left) - var(--dsh-agchat-safe-right))) / 2)); }
.dsh-agchat-scroll-bottom:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-agchat-scroll-bottom:focus-visible { outline:none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color); }
.dsh-agchat-lightbox { position:fixed; inset:0; z-index:50; display:flex; align-items:center; justify-content:center; padding:16px; background: var(--dsw-alias-bg-mask-3); }
.dsh-agchat-lightbox-card { display:flex; flex-direction:column; gap:8px; max-width:min(720px, 100%); max-height:90dvh; padding:10px; border:0; --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); border-radius:12px; background: var(--dsw-specific-menu); backdrop-filter: var(--dsw-menu-backdrop-filter); box-shadow: var(--dsw-elevation-prominent); }
.dsh-agchat-lightbox-head { display:flex; align-items:center; gap:8px; min-width:0; }
.dsh-agchat-lightbox-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12.5px; font-weight:600; }
.dsh-agchat-lightbox-img { display:block; max-width:100%; max-height:calc(90dvh - 64px); object-fit:contain; border-radius:8px; }
.dsh-agchat-sr { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; border:0; }
/* Motion & micro-interactions (single-line @keyframes stay scoped) */
@keyframes dsh-agchat-caret { 0%, 49% { opacity:1; } 50%, 100% { opacity:.15; } }
@keyframes dsh-agchat-enter-up { from { opacity:0; transform:translateY(8px); } to { opacity:1; transform:none; } }
@keyframes dsh-agchat-enter-down { from { opacity:0; transform:translateY(-6px); } to { opacity:1; transform:none; } }
@keyframes dsh-agchat-popover-up { from { opacity:0; transform:translateY(6px) scale(.97); } to { opacity:1; transform:none; } }
@keyframes dsh-agchat-popover-down { from { opacity:0; transform:translateY(-6px) scale(.97); } to { opacity:1; transform:none; } }
@keyframes dsh-agchat-sheet-up { from { opacity:0; transform:translateY(14px); } to { opacity:1; transform:none; } }
@keyframes dsh-agchat-slide-left { from { opacity:0; transform:translateX(8px); } to { opacity:1; transform:none; } }
@keyframes dsh-agchat-pop { from { opacity:0; transform:scale(.92); } to { opacity:1; transform:none; } }
@keyframes dsh-agchat-fade { from { opacity:0; } to { opacity:1; } }
@keyframes dsh-agchat-preview-in { from { opacity:0; transform:translateY(-50%) translateX(-4px); } to { opacity:1; transform:translateY(-50%) translateX(0); } }
@keyframes dsh-agchat-breathe { 0%, 100% { opacity:1; } 50% { opacity:.52; } }
@keyframes dsh-agchat-spin { from { transform:rotate(0deg); } to { transform:rotate(360deg); } }
@keyframes dsh-agchat-welcome-float { 0%, 100% { transform:translateY(0) scale(1); } 50% { transform:translateY(-3px) scale(1.05); } }
@keyframes dsh-agchat-running-glow { 0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, transparent); } 50% { box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary) 8%, transparent); } }
.dsh-agchat-status[data-state="connecting"] > svg { color: var(--dsw-alias-state-business-primary); animation: dsh-agchat-pulse 1.1s ease-in-out infinite; }
.dsh-agchat-status[data-state="stale"] > svg { animation: dsh-agchat-pulse 1.6s ease-in-out infinite; }
.dsh-agchat-body[data-streaming="true"]::after { animation: dsh-agchat-caret .95s steps(2, start) infinite; }
.dsh-agchat-tools-group[data-running="true"] .dsh-agchat-activity-label { animation: dsh-agchat-breathe 1.6s ease-in-out infinite; }
.dsh-agchat-tool[data-tone="running"] { animation: dsh-agchat-running-glow 1.8s ease-in-out infinite; }
.dsh-agchat-tool[data-tone="running"] .dsh-agchat-tool-status, .dsh-agchat-subagent[data-state="running"] .dsh-agchat-subagent-state { animation: dsh-agchat-breathe 1.6s ease-in-out infinite; }
.dsh-agchat-plan-list li[data-status="in_progress"] .dsh-agchat-plan-mark { display:inline-block; animation: dsh-agchat-spin 2.2s linear infinite; }
.dsh-agchat-row { animation: dsh-agchat-enter-up .18s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-notice, .dsh-agchat-resumed { animation: dsh-agchat-enter-up .16s ease-out both; }
.dsh-agchat-empty { animation: dsh-agchat-enter-up .26s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-empty-badge { transition: transform .22s cubic-bezier(0.16, 1, 0.3, 1), box-shadow .22s ease; }
.dsh-agchat-welcome-logo > svg { animation: dsh-agchat-welcome-float 2.2s ease-in-out 2; }
.dsh-agchat-permission, .dsh-agchat-elicitation, .dsh-agchat-qcard, .dsh-agchat-queued, .dsh-agchat-idle-session, .dsh-agchat-handoff-confirm, .dsh-agchat-handoff, .dsh-agchat-banner { animation: dsh-agchat-enter-up .18s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-attachment { animation: dsh-agchat-pop .16s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-local-history { animation: dsh-agchat-enter-up .18s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-local-confirm { animation: dsh-agchat-enter-down .14s ease-out both; }
.dsh-agchat-tools-group[open] > .dsh-agchat-tools, .dsh-agchat-tools-group[open] > .dsh-agchat-activity-thought, .dsh-agchat-tools-group[open] > .dsh-agchat-plans, .dsh-agchat-tools-group[open] > .dsh-agchat-receipts, .dsh-agchat-plan[open] > .dsh-agchat-plan-list, .dsh-agchat-plan[open] > .dsh-agchat-plan-document, .dsh-agchat-tool-diff[open] > .dsh-agchat-diff-body, .dsh-agchat-tool-detail-fold[open] > .dsh-agchat-tool-detail, .dsh-agchat-resource-preview[open] > pre, .dsh-agchat-details[open] > div { animation: dsh-agchat-enter-down .16s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-menu:not([data-sheet='true']) { transform-origin: bottom center; animation: dsh-agchat-popover-up .15s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-menu[data-sheet='true'] { animation: dsh-agchat-sheet-up .18s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-diag { transform-origin: top left; animation: dsh-agchat-popover-down .15s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-session-popover:not([data-anchor='composer']) { transform-origin: top right; animation: dsh-agchat-popover-down .15s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-session-popover[data-anchor='composer'] { transform-origin: bottom left; animation: dsh-agchat-popover-up .15s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-session-detail { animation: dsh-agchat-slide-left .15s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-session-body { animation: dsh-agchat-fade .14s ease both; }
.dsh-agchat-more { transform-origin: top right; animation: dsh-agchat-popover-down .14s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-turn-panel { transform-origin: bottom left; animation: dsh-agchat-popover-up .15s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-turn-preview { animation: dsh-agchat-preview-in .14s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-scroll-bottom { animation: dsh-agchat-pop .16s cubic-bezier(0.16, 1, 0.3, 1) both; transition: background .15s ease, transform .14s cubic-bezier(0.16, 1, 0.3, 1); }
.dsh-agchat-lightbox { animation: dsh-agchat-fade .15s ease both; }
.dsh-agchat-lightbox-card { animation: dsh-agchat-pop .18s cubic-bezier(0.16, 1, 0.3, 1) both; }
.dsh-agchat-drop-hint { animation: dsh-agchat-fade .14s ease both; }
.dsh-agchat-card { transition: border-color .15s ease, box-shadow .18s ease, transform .15s ease; }
.dsh-agchat-card[data-dragging="true"] { transform: scale(1.005); }
.dsh-agchat-add { transition: background .15s ease, transform .14s cubic-bezier(0.16, 1, 0.3, 1), opacity .15s ease; }
.dsh-agchat-add svg { transition: transform .18s cubic-bezier(0.16, 1, 0.3, 1); }
.dsh-agchat-add[data-open="true"] svg { transform: rotate(45deg); }
.dsh-agchat-send { transition: background .15s ease, transform .14s cubic-bezier(0.16, 1, 0.3, 1), opacity .15s ease; }
.dsh-agchat-iconbtn, .dsh-agchat-turn-trigger { transition: background .15s ease, color .15s ease, transform .12s ease; }
.dsh-agchat-button, .dsh-agchat-start-project, .dsh-agchat-model, .dsh-agchat-mode, .dsh-agchat-copy, .dsh-agchat-qcard-dismiss, .dsh-agchat-qcard-fill, .dsh-agchat-menu-icon { transition: background .15s ease, border-color .15s ease, color .15s ease, transform .12s ease; }
.dsh-agchat-chip-title > svg { transition: transform .15s ease; }
.dsh-agchat-menu-row, .dsh-agchat-session-item, .dsh-agchat-local-open { transition: background .12s ease; }
.dsh-agchat-turn-mark { transition: color .15s ease; }
.dsh-agchat-turn-mark::before { transition: width .16s cubic-bezier(0.16, 1, 0.3, 1); }
.dsh-agchat-image img, .dsh-agchat-attachment-thumb { transition: transform .18s cubic-bezier(0.16, 1, 0.3, 1); }
.dsh-agchat-add:active:not(:disabled), .dsh-agchat-send:active:not(:disabled), .dsh-agchat-iconbtn:active:not(:disabled), .dsh-agchat-turn-trigger:active, .dsh-agchat-scroll-bottom:active { transform: scale(.92); }
.dsh-agchat-button:active:not(:disabled), .dsh-agchat-start-project:active:not(:disabled), .dsh-agchat-qcard-option:active:not(:disabled) { transform: scale(.98); }
@media (hover:hover) {
  .dsh-agchat-send:hover:not(:disabled) { transform: scale(1.05); }
  .dsh-agchat-scroll-bottom:hover { transform: translateY(-1px); }
  .dsh-agchat-empty-badge:not(.dsh-agchat-welcome-logo):hover { transform: translateY(-2px) scale(1.03); }
  .dsh-agchat-image:hover img { transform: scale(1.02); }
  .dsh-agchat-attachment-preview:hover .dsh-agchat-attachment-thumb { transform: scale(1.08); }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-agchat *, .dsh-agchat *::before, .dsh-agchat *::after { animation:none !important; transition:none !important; }
}
body[data-ds-dark-theme] .dsh-agchat-diag, body[data-ds-dark-theme] .dsh-agchat-menu, body[data-ds-dark-theme] .dsh-agchat-scroll-bottom, body[data-ds-dark-theme] .dsh-agchat-turn-panel, body[data-ds-dark-theme] .dsh-agchat-turn-preview, body[data-ds-dark-theme] .dsh-agchat-lightbox-card { --dsw-elevation-stroke-color: var(--dsw-alias-border-l3); }
body[data-ds-dark-theme] .dsh-agchat-session-popover { --dsw-elevation-stroke-color: var(--dsw-alias-border-l3); }
body[data-ds-dark-theme] .dsh-agchat-stat-panel { --dsw-elevation-stroke-color: var(--dsw-alias-border-l3); }
@media (pointer: coarse) {
  .dsh-agchat-scroll-bottom { width:44px; height:44px; }
  .dsh-agchat-button { min-height:44px; padding:10px 14px; }
  .dsh-agchat-add { position:relative; width:32px; height:32px; }
  .dsh-agchat-model { position:relative; height:30px; padding:0 5px 0 7px; font-size:12px; line-height:18px; }
  .dsh-agchat-mode { position:relative; height:30px; padding:0 5px 0 6px; font-size:12px; line-height:18px; }
  .dsh-agchat-chip-title { position:relative; min-height:28px; padding:2px 8px; }
  .dsh-agchat-status { position:relative; height:32px; padding:0 6px; }
  .dsh-agchat-iconbtn { position:relative; width:32px; height:32px; }
  .dsh-agchat-model::after, .dsh-agchat-chip-title::after, .dsh-agchat-status::after { content:''; position:absolute; inset:-8px 0; }
  .dsh-agchat-mode::after { content:''; position:absolute; inset:-8px 0; }
  .dsh-agchat-iconbtn::after { content:''; position:absolute; inset:-6px -1px; }
  .dsh-agchat-add::after { content:''; position:absolute; inset:-6px; }
  .dsh-agchat-send::after { content:''; position:absolute; inset:-8px; }
  .dsh-agchat-toolbar .dsh-agchat-send-group { gap:20px; }
  .dsh-agchat-more-item { min-height:44px; }
  .dsh-agchat-start-project, .dsh-agchat-start-button { height:44px; }
  .dsh-agchat-session-new, .dsh-agchat-session-item { min-height:44px; }
  .dsh-agchat-usage-refresh { min-height:44px; padding:10px 12px; }
  .dsh-agchat-cli-update-btn { min-height:44px; padding:10px 12px; }
  .dsh-agchat-send { position:relative; }
  .dsh-agchat-input, .dsh-agchat-menu-search { font-size:16px; }
  .dsh-agchat-menu-search { min-height:44px; padding:8px 10px; }
  .dsh-agchat-menu-icon { width:44px; height:44px; }
  .dsh-agchat-menu-row { min-height:44px; padding:9px 8px; }
  .dsh-agchat-md-copy { min-height:44px; padding:8px 10px; }
  .dsh-agchat-attachment button { display:inline-flex; align-items:center; justify-content:center; min-width:44px; min-height:44px; padding:0; }
  .dsh-agchat-draft-attachments { --dsh-agchat-draft-tile:88px; }
  .dsh-agchat-draft-image-remove { width:44px; height:44px; top:0; right:0; place-items:start end; padding:3px; }
  .dsh-agchat-draft-image-remove > span { width:36px; height:36px; }
  .dsh-agchat-copy-row .dsh-agchat-copy-wrap { opacity:1; }
  .dsh-agchat-copy { width:44px; height:44px; }
  .dsh-agchat-local-open { min-height:44px; }
  .dsh-agchat-history-row-continue { min-height:44px; }
  .dsh-agchat-queued button { min-height:44px; }
  .dsh-agchat-details summary { padding:10px 0; }
  summary.dsh-agchat-tools-summary { min-height:44px; line-height:44px; }
  .dsh-agchat-plan-head { min-height:44px; padding:10px 0; }
  .dsh-agchat-tool-detail-more, .dsh-agchat-diff-path, .dsh-agchat-resource-preview summary { min-height:44px; padding:10px 0; }
  .dsh-agchat-diff-fold { min-height:44px; padding:10px 0; }
  .dsh-agchat-qcard-option { min-height:44px; }
  .dsh-agchat-qcard-fill { min-height:44px; padding:8px 10px; border-color: var(--dsw-alias-border-l2); }
  .dsh-agchat-qcard-dismiss { width:44px; height:44px; }
  .dsh-agchat-qcard-input { min-height:44px; font-size:16px; }
}
@media (max-width: 600px) {
  .dsh-agchat { --dsh-agchat-pad-inline:12px; --dsh-agchat-pad-block:12px; }
  .dsh-agchat:not([data-surface='right']) .dsh-agchat-header { border-bottom-color: var(--dsw-alias-border-l2); }
  .dsh-agchat-statusbar { padding-top:calc(4px + var(--dsh-agchat-top-chrome)); padding-bottom:4px; }
  .dsh-agchat-statusbar-inner { gap:2px; }
  .dsh-agchat-status { height:28px; padding:0 4px; gap:4px; font-size:11px; line-height:16px; }
  .dsh-agchat-heading { max-width:min(124px, 34vw); margin-inline-start:0; }
  .dsh-agchat-title { font-size:12px; line-height:1.25; }
  .dsh-agchat-status > svg { width:13px; height:13px; }
  .dsh-agchat-sub { gap:3px; font-size:10px; line-height:1.25; }
  .dsh-agchat-sub svg { width:10px; height:10px; }
  .dsh-agchat-iconbtn { width:28px; height:28px; }
  .dsh-agchat-iconbtn svg { width:15px; height:15px; }
  /* One bar, never a wrap: the session pill truncates before the icons move. */
  .dsh-agchat-chip-title { min-height:24px; max-width:52vw; padding:2px 6px 2px 7px; gap:3px; font-size:11px; line-height:16px; }
  .dsh-agchat-chip-title svg { width:10px; height:10px; }
  .dsh-agchat-diag { position:fixed; top:calc(var(--dsh-agchat-top-chrome) + 8px); left:8px; right:8px; width:auto; max-height:min(560px, 80dvh, calc(100dvh - var(--dsh-agchat-top-chrome) - 16px - env(safe-area-inset-bottom, 0px))); }
  .dsh-agchat:not([data-surface='right']) .dsh-agchat-session-popover[data-anchor='header'] { position:fixed; top:calc(var(--dsh-agchat-top-chrome) + 8px); left:8px; right:8px; width:auto; max-height:min(70dvh, 440px); }
  .dsh-agchat-start { gap:6px; }
  .dsh-agchat-start-project { max-width:58%; }
  .dsh-agchat:not([data-surface='right']) .dsh-agchat-session-popover[data-anchor='composer'] { position:absolute; top:auto; bottom:calc(100% + 6px); left:0; right:0; width:100%; max-height:min(60dvh, 440px); }
  .dsh-agchat-scroll { gap:10px; }
  .dsh-agchat-menu { max-height:min(320px, 50dvh, var(--dsh-agchat-menu-room, 50dvh)); }
  .dsh-agchat-composer { gap:6px; }
  .dsh-agchat:not([data-surface='right']) .dsh-agchat-card { padding:10px 10px 8px; border-radius:18px; }
  .dsh-agchat-toolbar { gap:4px; }
  .dsh-agchat-toolbar > .dsh-agchat-spacer { order:1; flex:1 1 6px; min-width:6px; }
  .dsh-agchat-toolbar > :is(.dsh-agchat-send, .dsh-agchat-send-group) { order:2; }
  .dsh-agchat-add { width:26px; height:26px; }
  .dsh-agchat-add svg { width:13px; height:13px; }
  .dsh-agchat-send { width:26px; height:26px; }
  .dsh-agchat-send-group { gap:4px; }
  .dsh-agchat-queued { flex-wrap:wrap; }
  .dsh-agchat-queued-main { flex:1 1 100%; }
  .dsh-agchat-queued .dsh-agchat-spacer { display:none; }
  .dsh-agchat-queued-count { margin-inline-end:auto; }
  .dsh-agchat-composer-hint { display:none; }
  .dsh-agchat-mode { height:26px; padding:0 4px 0 5px; gap:2px; font-size:12px; line-height:16px; }
  .dsh-agchat-mode-icon svg { width:14px; height:14px; }
  .dsh-agchat-model { height:26px; max-width:min(160px, 42vw); padding:0 4px 0 6px; gap:2px; font-size:12px; line-height:16px; }
  .dsh-agchat-config-pickers .dsh-agchat-model[data-picker='effort'] { flex:0 1 auto; max-width:min(84px, 26vw); }
  .dsh-agchat-config-pickers .dsh-agchat-model[data-picker='effort']:only-of-type { max-width:min(140px, 44vw); }
  .dsh-agchat-mode-chevron, .dsh-agchat-model-chevron { display:inline-flex; align-items:center; }
  .dsh-agchat-mode-chevron svg, .dsh-agchat-model-chevron svg { width:10px; height:10px; }
  .dsh-agchat-composer-dock { gap:4px; padding-top:1px; }
  .dsh-agchat-stat-anchor { font-size:11px; line-height:16px; }
  .dsh-agchat-stat-pill { gap:3px; padding:1px 4px; }
  .dsh-agchat-stat-pill svg { width:13px; height:13px; }
  .dsh-agchat-stat-sep { margin:0 3px; }
  .dsh-agchat-composer-context { gap:3px; font-size:11px; line-height:16px; }
  .dsh-agchat-context-ring { width:12px; height:12px; }
  .dsh-agchat-history-row { flex-wrap:wrap; }
  .dsh-agchat-history-row-continue { margin-inline-start:auto; }
}
@media (max-width: 600px) and (pointer: coarse) {
  .dsh-agchat-add::after { inset:-9px -6px; }
  .dsh-agchat-send::after { inset:-9px; }
  .dsh-agchat-iconbtn::after { inset:-8px -1px; }
  .dsh-agchat-chip-title::after { inset:-10px 0; }
  .dsh-agchat-model::after { inset:-9px 0; }
  .dsh-agchat-mode::after { inset:-9px 0; }
}
@media (max-height: 560px) {
  .dsh-agchat-statusbar { padding-top:calc(4px + var(--dsh-agchat-top-chrome)); padding-bottom:2px; }
  .dsh-agchat-scroll { gap:8px; }
  .dsh-agchat-input { min-height:44px; max-height:120px; }
  .dsh-agchat-composer { gap:6px; }
}
@media (max-height: 460px) {
  .dsh-agchat-sub, .dsh-agchat:not([data-viewing='true']) .dsh-agchat-chip-title { display:none; }
  .dsh-agchat-statusbar { padding-top:calc(4px + var(--dsh-agchat-top-chrome)); padding-bottom:2px; }
  .dsh-agchat-input { min-height:40px; max-height:88px; }
  .dsh-agchat-empty h2 { display:none; }
}
.dsh-agchat[data-keyboard-open='true'] .dsh-agchat-sub { display:none; }
.dsh-agchat[data-keyboard-open='true'] .dsh-agchat-statusbar { padding-top:calc(4px + var(--dsh-agchat-top-chrome)); padding-bottom:2px; }
.dsh-agchat[data-keyboard-open='true'] .dsh-agchat-scroll { gap:8px; }
.dsh-agchat[data-keyboard-open='true'] .dsh-agchat-composer { gap:4px; padding-top:6px; }
.dsh-agchat[data-keyboard-open='true'] .dsh-agchat-permission,
.dsh-agchat[data-keyboard-open='true'] .dsh-agchat-elicitation { max-height:clamp(44px, calc((100vh - var(--dsh-agchat-keyboard-inset, 0px)) * .34), 9rem); }
.dsh-agchat[data-keyboard-open='true'] .dsh-agchat-model { max-width:min(180px, 42vw); }
.dsh-agchat[data-keyboard-open='true'] .dsh-agchat-input { height:44px; min-height:40px; max-height:96px; }
@media (max-height: 460px) {
  .dsh-agchat[data-keyboard-open='true'] .dsh-agchat-header { display:none; }
  .dsh-agchat[data-keyboard-open='true'] .dsh-agchat-composer { padding-top:2px; gap:2px; }
  .dsh-agchat[data-keyboard-open='true'] .dsh-agchat-composer-dock,
  .dsh-agchat[data-keyboard-open='true'] .dsh-agchat-composer-context { display:none; }
  .dsh-agchat[data-keyboard-open='true'] .dsh-agchat-input { height:40px; min-height:36px; max-height:88px; }
}
@media (max-height: 460px) and (pointer: coarse) {
  .dsh-agchat-model { max-width:min(160px, 36vw); }
  .dsh-agchat-input { height:40px; min-height:36px; max-height:88px; }
}
/* The host tab body already reserves the titlebar and tab strip. Measure this
   pane, not the viewport: docked, split, fullscreen and floating use one view. */
.dsh-agchat[data-surface='right'] { position:relative; container:dsh-agchat-pane / size; height:100%; --dsh-agchat-top-chrome:0px; --dsh-agchat-safe-left:var(--dsh-agchat-pad-inline); --dsh-agchat-safe-right:var(--dsh-agchat-pad-inline); }
.dsh-agchat[data-surface='right'] .dsh-agchat-statusbar { padding:4px var(--dsh-agchat-safe-right) 4px var(--dsh-agchat-safe-left); }
.dsh-agchat[data-surface='right'] .dsh-agchat-scroll { gap:12px; padding:12px var(--dsh-agchat-safe-right) 12px var(--dsh-agchat-safe-left); }
.dsh-agchat[data-surface='right'] .dsh-agchat-diag { position:absolute; inset:calc(100% + 6px) 0 auto; width:min(420px, 100%); max-height:min(560px, 76cqh); }
.dsh-agchat[data-surface='right'] .dsh-agchat-session-popover { position:absolute; inset:calc(100% + 6px) 0 auto auto; max-height:min(440px, 70cqh); }
.dsh-agchat[data-surface='right'] .dsh-agchat-session-popover[data-anchor='composer'] { inset:auto auto calc(100% + 6px) 0; }
.dsh-agchat[data-surface='right'] .dsh-agchat-menu { max-height:min(340px, var(--dsh-agchat-menu-room, 52cqh)); }
/* Keep the same anchored element (and its focus) in short panes. Offset it
   back to the pane's top and size it to the usable part of that pane. */
.dsh-agchat[data-surface='right'] .dsh-agchat-menu[data-sheet='true'] { position:absolute; inset:var(--dsh-agchat-pane-menu-top, 0px) 0 auto; height:max(0px, calc(100cqh - var(--dsh-agchat-keyboard-inset, 0px) - 8px)); max-height:none; padding:4px; }
.dsh-agchat[data-surface='right'] .dsh-agchat-lightbox { position:absolute; }
.dsh-agchat[data-surface='right'] .dsh-agchat-lightbox-card { max-height:100%; min-height:0; }
.dsh-agchat[data-surface='right'] .dsh-agchat-lightbox-img { min-height:0; max-height:100%; }
@media (min-width: 601px) {
@container dsh-agchat-pane (max-width: 560px) {
  .dsh-agchat[data-surface='right'] > :is(.dsh-agchat-header, .dsh-agchat-reading-pane, .dsh-agchat-composer) { --dsh-agchat-pad-inline:10px; --dsh-agchat-pad-block:10px; --dsh-agchat-safe-left:var(--dsh-agchat-pad-inline); --dsh-agchat-safe-right:var(--dsh-agchat-pad-inline); }
  .dsh-agchat[data-surface='right'] :is(.dsh-agchat-heading, .dsh-agchat-composer-hint) { display:none; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-chip-title { max-width:100%; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-history-row { flex-wrap:wrap; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-toolbar { gap:4px; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-model { max-width:min(220px, 36cqw); }
  .dsh-agchat[data-surface='right'] .dsh-agchat-composer-dock { gap:4px; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-stat-anchor { font-size:11px; line-height:16px; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-stat-pill { gap:3px; padding:1px 4px; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-stat-sep { margin:0 3px; }
}
@container dsh-agchat-pane (max-width: 300px) {
  .dsh-agchat[data-surface='right'] .dsh-agchat-toolbar { flex-wrap:wrap; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-model { flex:0 1 auto; max-width:calc(100cqw - 40px); }
  .dsh-agchat[data-surface='right'] .dsh-agchat-composer-dock { gap:2px; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-composer-context-text { display:none; }
  .dsh-agchat[data-surface='right'] :is(.dsh-agchat-send, .dsh-agchat-send-group) { margin-inline-start:auto; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-handoff-command { flex-wrap:wrap; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-start { flex-wrap:wrap; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-start-button { flex:1 1 100%; }
}
}
@container dsh-agchat-pane (max-height: 460px) {
  .dsh-agchat[data-surface='right'] .dsh-agchat-statusbar { padding-block:4px; }
  .dsh-agchat[data-surface='right'] :is(.dsh-agchat-sub, .dsh-agchat-composer-dock, .dsh-agchat-composer-context),
  .dsh-agchat[data-surface='right']:not([data-viewing='true']) .dsh-agchat-chip-title { display:none; }
  .dsh-agchat[data-surface='right'] :is(.dsh-agchat-handoff, .dsh-agchat-handoff-confirm, .dsh-agchat-permission, .dsh-agchat-elicitation, .dsh-agchat-attachments) { max-height:24cqh; overflow:auto; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-draft-attachments { --dsh-agchat-draft-room:30cqh; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-composer { padding-top:4px; gap:4px; }
  .dsh-agchat[data-surface='right'] .dsh-agchat-input { min-height:36px; max-height:60px; }
}
`

    // The bundle detail page can mount without the chat and its stylesheet.
    const SETTINGS_STYLE = `
.dsh-agchat-settings { display:flex; flex-direction:column; min-width:0; border:1px solid var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.dsh-agchat-settings-block.dsh-agchat-settings-head { display:flex; flex-direction:column; gap:4px; min-width:0; }
.dsh-agchat-settings-title { margin:0; font-size:15px; line-height:1.4; font-weight:600; }
.dsh-agchat-settings-block { display:grid; gap:12px; min-width:0; padding:14px 16px; }
.dsh-agchat-settings-block + .dsh-agchat-settings-block { border-top:1px solid var(--dsw-alias-border-l2); }
.dsh-agchat-settings-group-title { margin:0; font-size:13px; line-height:18px; font-weight:650; }
.dsh-agchat-settings-footer { background:var(--dsw-alias-bg-layer-3); border-radius:0 0 11px 11px; }
.dsh-agchat-settings-footer > .dsh-agchat-settings-actions { justify-content:flex-end; }
.dsh-agchat-settings-footer > .dsh-agchat-settings-actions > [role='status'] { margin-inline-end:auto; }
.dsh-agchat-settings-field { display:flex; flex-direction:column; gap:6px; min-width:0; }
.dsh-agchat-settings-label { font-size:12.5px; line-height:18px; font-weight:550; color:var(--dsw-alias-label-primary); }
.dsh-agchat-settings-hint { margin:0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
.dsh-agchat-settings-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
.dsh-agchat-settings-input { flex:1 1 220px; box-sizing:border-box; min-width:0; width:100%; min-height:36px; padding:0 10px; border:1px solid var(--dsw-alias-border-l3); border-radius:8px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; }
.dsh-agchat-settings-input:focus-visible, .dsh-agchat-settings-button:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
.dsh-agchat-settings-input[aria-invalid='true'] { border-color:var(--dsw-alias-state-error-primary); }
.dsh-agchat-settings-input:disabled { opacity:.55; cursor:not-allowed; }
.dsh-agchat-settings-number { flex:none; }
.dsh-agchat-settings-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 180px), 1fr)); gap:8px 12px; }
.dsh-agchat-settings-candidate { display:flex; flex-direction:column; gap:4px; min-width:0; padding:8px 10px; border:.5px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-1); font-size:12px; line-height:18px; }
.dsh-agchat-settings-candidate code { font-family:var(--ds-font-family-code, ui-monospace, monospace); color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.dsh-agchat-settings-candidate-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
.dsh-agchat-settings-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.dsh-agchat-settings-button { box-sizing:border-box; min-height:36px; max-width:100%; padding:6px 12px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; font-weight:600; cursor:pointer; overflow-wrap:anywhere; }
.dsh-agchat-settings-button:hover:not(:disabled) { border-color:var(--dsw-alias-label-dimmed); }
.dsh-agchat-settings-button[data-variant='primary'] { border-color:transparent; background:var(--dsw-alias-button-primary-fill); color:var(--dsw-alias-label-primary-foreground); }
.dsh-agchat-settings-button[data-variant='primary']:hover:not(:disabled) { border-color:transparent; background:var(--dsw-alias-button-primary-hover); }
.dsh-agchat-settings-button:disabled { opacity:.55; cursor:not-allowed; }
.dsh-agchat-settings-confirm { display:flex; flex-direction:column; gap:8px; min-width:0; }
.dsh-agchat-settings-note { margin:0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-tertiary); }
.dsh-agchat-settings-note a { color:var(--dsw-alias-brand-text); text-decoration:underline; text-underline-offset:2px; }
.dsh-agchat-settings-note a:focus-visible { outline:none; box-shadow:0 0 0 2px var(--dsw-focus-ring-color); border-radius:2px; }
.dsh-agchat-settings-warning { margin:0; padding:6px 10px; border-inline-start:2px solid var(--dsw-alias-state-warn-primary); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; }
.dsh-agchat-settings-error { margin:0; padding:6px 10px; border-inline-start:2px solid var(--dsw-alias-state-error-primary); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-state-error-primary); font-size:12px; line-height:18px; overflow-wrap:anywhere; }
.dsh-agchat-settings-error code { color:var(--dsw-alias-label-tertiary); font-family:var(--ds-font-family-code, ui-monospace, monospace); font-size:11px; }
.dsh-agchat-settings-status { font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.dsh-agchat-settings-status[data-tone='saved'] { color:var(--dsw-alias-label-primary); }
.dsh-agchat-settings-status[data-tone='busy'] { color:var(--dsw-alias-label-tertiary); }
@media (pointer: coarse) {
  .dsh-agchat-settings-input, .dsh-agchat-settings-button { min-height:44px; }
  .dsh-agchat-settings-input { font-size:16px; }
}
`

    /**
     * Sidebar glyph from the supplied Antigravity SVG, themed with currentColor.
     * @param {{size?: number}} props - sidebar icon props.
     * @returns {object} React element.
     */
    function PanelIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 18
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'currentColor',
        'aria-hidden': 'true',
        focusable: 'false',
      }, h('path', { d: 'M19.94 20.59c1.09.82 2.73.27 1.23-1.23C16.67 15 17.62 3 12.03 3S7.39 15 2.89 19.36c-1.64 1.64.14 2.05 1.23 1.23c4.23-2.86 3.95-7.91 7.91-7.91s3.68 5.05 7.91 7.91' }))
    }

    /** Google Antigravity press-kit full-color icon, fitted to the existing sidebar glyph. */
    function ColorPanelIcon({ size }) {
      const id = useId()
      return h('svg', { width: size, height: size, viewBox: '8 8 164 164', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z", fill: "#3186FF" }),
        h('mask', { id: `${id}-0`, style: { maskType: 'alpha' }, maskUnits: "userSpaceOnUse", x: "22", y: "28", width: "136", height: "125" },
          h('path', { d: "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z", fill: "white" })),
        h('g', { mask: `url(#${id}-0)` },
          h('g', { filter: `url(#${id}-1)` },
            h('ellipse', { cx: "36.6225", cy: "43.0872", rx: "36.6225", ry: "43.0872", transform: "matrix(-0.112784 0.99362 -0.99362 -0.112781 106.557 -26.4847)", fill: "#FFE432" })),
          h('g', { filter: `url(#${id}-2)` },
            h('ellipse', { cx: "155.163", cy: "54.9292", rx: "47.4118", ry: "48.4541", transform: "rotate(76.9243 155.163 54.9292)", fill: "#FC413D" })),
          h('g', { filter: `url(#${id}-3)` },
            h('ellipse', { cx: "14.6006", cy: "65.4425", rx: "49.5515", ry: "64.192", transform: "rotate(74.1257 14.6006 65.4425)", fill: "#00B95C" })),
          h('g', { filter: `url(#${id}-4)` },
            h('ellipse', { cx: "14.6006", cy: "65.4425", rx: "49.5515", ry: "64.192", transform: "rotate(74.1257 14.6006 65.4425)", fill: "#00B95C" })),
          h('g', { filter: `url(#${id}-5)` },
            h('ellipse', { cx: "18.1226", cy: "67.414", rx: "48.5679", ry: "53.4688", transform: "rotate(45.6065 18.1226 67.414)", fill: "#00B95C" })),
          h('g', { filter: `url(#${id}-6)` },
            h('ellipse', { cx: "121.837", cy: "166.945", rx: "46.6356", ry: "44.9084", transform: "rotate(76.9243 121.837 166.945)", fill: "#3186FF" })),
          h('g', { filter: `url(#${id}-7)` },
            h('ellipse', { cx: "53.9456", cy: "56.8997", rx: "53.9456", ry: "56.8997", transform: "matrix(-0.409539 0.912293 -0.912294 -0.409537 162.811 -25.895)", fill: "#FBBC04" })),
          h('g', { filter: `url(#${id}-8)` },
            h('path', { d: "M4.21557 239.063C-25.3231 227.467 25.1577 132.061 37.7105 100.085C50.2634 68.1097 84.3853 51.5888 113.924 63.1848C143.463 74.7809 178.474 138.65 165.921 170.626C153.368 202.601 33.7543 250.659 4.21557 239.063Z", fill: "#3186FF" })),
          h('g', { filter: `url(#${id}-9)` },
            h('path', { d: "M183.197 120.315C175.289 129.545 154.652 124.839 137.102 109.803C119.553 94.7668 111.738 75.0955 119.646 65.8656C127.554 56.6357 148.191 61.3423 165.74 76.3782C183.289 91.414 191.105 111.085 183.197 120.315Z", fill: "#749BFF" })),
          h('g', { filter: `url(#${id}-10)` },
            h('ellipse', { cx: "148.928", cy: "36.7252", rx: "71.1018", ry: "44.199", transform: "rotate(34.0763 148.928 36.7252)", fill: "#FC413D" })),
          h('g', { filter: `url(#${id}-11)` },
            h('ellipse', { cx: "37.848", cy: "46.0346", rx: "38.1008", ry: "22.1575", transform: "rotate(112.516 37.848 46.0346)", fill: "#FFEE48" }))),
        h('defs', null,
          h('filter', { id: `${id}-1`, x: "4.09591", y: "-44.1761", width: "111.037", height: "98.4416", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "6.25234" })),
          h('filter', { id: `${id}-2`, x: "46.2974", y: "-53.0009", width: "217.731", height: "215.86", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "30.2268" })),
          h('filter', { id: `${id}-3`, x: "-100.018", y: "-36.7558", width: "229.238", height: "204.397", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "25.6957" })),
          h('filter', { id: `${id}-4`, x: "-100.018", y: "-36.7558", width: "229.238", height: "204.397", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "25.6957" })),
          h('filter', { id: `${id}-5`, x: "-84.3985", y: "-35.003", width: "205.042", height: "204.834", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "25.6957" })),
          h('filter', { id: `${id}-6`, x: "27.9915", y: "71.5493", width: "187.691", height: "190.791", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "24.4184" })),
          h('filter', { id: `${id}-7`, x: "-11.8808", y: "-98.7085", width: "201.38", height: "197.45", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "22.1301" })),
          h('filter', { id: `${id}-8`, x: "-44.4432", y: "19.9522", width: "252.513", height: "260.404", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "19.7631" })),
          h('filter', { id: `${id}-9`, x: "81.1915", y: "25.7722", width: "140.46", height: "134.637", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "17.6843" })),
          h('filter', { id: `${id}-10`, x: "55.1499", y: "-47.2531", width: "187.555", height: "167.957", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "14.9365" })),
          h('filter', { id: `${id}-11`, x: "-24.2633", y: "-27.1515", width: "124.223", height: "146.372", filterUnits: "userSpaceOnUse", colorInterpolationFilters: "sRGB" },
            h('feGaussianBlur', { stdDeviation: "18.4865" }))))
    }

    /** Only the left sidebar reflects process activity, not panel selection. */
    function SidebarPanelIcon({ size = 18 }) {
      const [processActive, setProcessActive] = useState(false)
      useEffect(() => {
        let request = null
        let nextPoll
        async function poll() {
          if (document.hidden || request !== null) return
          const controller = new AbortController()
          request = controller
          const timeout = setTimeout(() => controller.abort(), SIDEBAR_PROCESS_POLL_MS)
          let active = false
          try {
            const response = await fetch(`${API}/state?view=process`, {
              credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
            })
            if (response.ok) {
              const result = await response.json()
              active = result?.ok === true && result.value?.active === true
            }
          } catch {
            // If the host is unavailable, don't imply that the process is live.
          } finally {
            clearTimeout(timeout)
            if (request === controller) {
              request = null
              setProcessActive(active)
              nextPoll = setTimeout(poll, SIDEBAR_PROCESS_POLL_MS)
            }
          }
        }
        function syncVisibility() {
          clearTimeout(nextPoll)
          if (document.hidden) {
            request?.abort()
            request = null
          } else {
            void poll()
          }
        }
        document.addEventListener('visibilitychange', syncVisibility)
        void poll()
        return () => {
          document.removeEventListener('visibilitychange', syncVisibility)
          clearTimeout(nextPoll)
          request?.abort()
          request = null
        }
      }, [])
      return h(processActive ? ColorPanelIcon : PanelIcon, { size })
    }

    /**
     * Small padlock marking a path that cannot be changed while connected.
     * @param {{size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function LockIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 12
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('rect', { x: 5, y: 11, width: 14, height: 9, rx: 2 }),
      h('path', { d: 'M8 11V8a4 4 0 0 1 8 0v3' }))
    }

    /**
     * Shared outline glyph for the header's secondary controls.
     * @param {number} size - icon edge in px.
     * @param {Array<object>} paths - SVG children.
     * @returns {object} React element.
     */
    function OutlineIcon(size, paths) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, ...paths)
    }

    /** Clock glyph for the saved-history entry. */
    function HistoryIcon({ size = 16 }) {
      return OutlineIcon(size, [
        h('circle', { cx: 8, cy: 8, r: 6 }),
        h('path', { d: 'M8 4.5V8l2.2 1.5' }),
      ])
    }

    /** Folder glyph for the project picker. */
    function FolderIcon({ size = 16 }) {
      return OutlineIcon(size, [
        h('path', { d: 'M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3l1.5 1.5H12a1.5 1.5 0 0 1 1.5 1.5v4.5A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5Z' }),
      ])
    }

    /** Three-dot glyph for the secondary action menu. */
    function MoreIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true', focusable: 'false',
      },
      h('circle', { cx: 3.5, cy: 8, r: 1.4 }),
      h('circle', { cx: 8, cy: 8, r: 1.4 }),
      h('circle', { cx: 12.5, cy: 8, r: 1.4 }))
    }

    /** Gear glyph for opening this bundle's settings page from the chat menu. */
    function SettingsIcon({ size = 16 }) {
      return OutlineIcon(size, [
        h('circle', { cx: 8, cy: 8, r: 2.4 }),
        h('path', { d: 'M8 2.5v1.5M8 12v1.5M2.5 8H4M12 8h1.5M4.1 4.1l1 1M10.9 10.9l1 1M11.9 4.1l-1 1M5.1 10.9l-1 1' }),
      ])
    }

    /** Cross glyph for leaving the panel. */
    function CloseIcon({ size = 16 }) {
      return OutlineIcon(size, [h('path', { d: 'M4 4l8 8M12 4l-8 8' })])
    }

    /** Circular-arrow glyph for resuming a paused sync. */
    function RefreshIcon({ size = 16 }) {
      return OutlineIcon(size, [
        h('path', { d: 'M13 8a5 5 0 1 1-1.5-3.6' }),
        h('path', { d: 'M13 3.5V6h-2.5' }),
      ])
    }

    /** Terminal-prompt glyph for continuing in a terminal. */
    function TerminalIcon({ size = 16 }) {
      return OutlineIcon(size, [
        h('path', { d: 'M3.5 5l3 3-3 3' }),
        h('path', { d: 'M8.5 11.5h4' }),
      ])
    }

    /** Branch glyph for forking the current session. */
    function ForkIcon({ size = 16 }) {
      return OutlineIcon(size, [
        h('circle', { cx: 5, cy: 3.5, r: 1.5 }),
        h('circle', { cx: 11, cy: 5.5, r: 1.5 }),
        h('circle', { cx: 5, cy: 12.5, r: 1.5 }),
        h('path', { d: 'M5 5v6M11 7v1a2 2 0 0 1-2 2H5' }),
      ])
    }

    /** Power glyph for ending the session. */
    function PowerIcon({ size = 16 }) {
      return OutlineIcon(size, [
        h('path', { d: 'M8 2.5v5' }),
        h('path', { d: 'M5.2 4.4a5 5 0 1 0 5.6 0' }),
      ])
    }

    /** Down-arrow glyph for the scroll-to-bottom control. */
    function ArrowDownIcon({ size = 16 }) {
      return OutlineIcon(size, [
        h('path', { d: 'M8 3.5v9' }),
        h('path', { d: 'M4.5 9l3.5 3.5L11.5 9' }),
      ])
    }

    /**
     * Round plus glyph for the composer's single command/attachment trigger.
     * Outline only, so it matches the Host InputBar add control.
     * @param {{size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function PlusIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 14
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('path', { d: 'M8 3.25v9.5M3.25 8h9.5' }))
    }

    /**
     * Paperclip glyph for the attachment row inside the command popover.
     * @param {{size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function AttachIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 14
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('path', { d: 'M10.7 5.3 6.1 9.9a1.7 1.7 0 0 0 2.4 2.4l4.8-4.8a3.1 3.1 0 0 0-4.4-4.4L4.1 7.9a4.4 4.4 0 0 0 6.3 6.3l3.1-3.1' }))
    }

    /**
     * Trailing selected marker for a choice row; stroked, never filled.
     * @param {{size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function CheckIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 14
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('path', { d: 'M3.25 8.5 6.5 11.75 12.75 4.5' }))
    }

    /**
     * Small down chevron for the model pill.
     * @param {{size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function ChevronDownIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 12
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('path', { d: 'M4 6.25 8 10.25 12 6.25' }))
    }

    /**
     * Distinct outline glyph for each native permission mode (`default`,
     * `accept-edits`, `auto`, `plan`, plus a sliders fallback for any other
     * agent-advertised mode id).
     * @param {{mode?: string, size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function PermissionModeIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 15
      const mode = props.mode
      const shapes = mode === 'default'
        ? [h('path', { d: 'M8 2.25 3.25 4.25v3.5c0 3.05 2.02 5.45 4.75 6.25 2.73-.8 4.75-3.2 4.75-6.25v-3.5Z' })]
        : mode === 'accept-edits'
          ? [
            h('path', { d: 'M10.9 2.6a1.35 1.35 0 0 1 1.9 0l.6.6a1.35 1.35 0 0 1 0 1.9L6 12.5l-3.2.7.7-3.2Z' }),
            h('path', { d: 'M9.6 3.9l2.5 2.5' }),
          ]
          : mode === 'auto'
            ? [h('path', { d: 'M9.2 2.25 4 8.75h3.8l-.9 5 5.1-6.5H8.2Z' })]
            : mode === 'plan'
              ? [
                h('rect', { x: 5.75, y: 2, width: 4.5, height: 2.5, rx: 0.75 }),
                h('path', { d: 'M5.75 3.25H4.25A1.25 1.25 0 0 0 3 4.5v8a1.25 1.25 0 0 0 1.25 1.25h7.5A1.25 1.25 0 0 0 13 12.5v-8a1.25 1.25 0 0 0-1.25-1.25h-1.5' }),
                h('path', { d: 'M5.5 7.5h5M5.5 10.25h3.5' }),
              ]
              : [
                h('path', { d: 'M2.75 5h2.5M8.25 5h5M2.75 11h6M11.75 11h1.5' }),
                h('circle', { cx: 6.75, cy: 5, r: 1.5 }),
                h('circle', { cx: 10.25, cy: 11, r: 1.5 }),
              ]
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, ...shapes)
    }

    /**
     * Upward-arrow send glyph for the round composer send control.
     * @param {{size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function SendIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('path', { d: 'M8 12.5V3.5M8 3.5L4.5 7M8 3.5L11.5 7' }))
    }

    /**
     * Filled rounded square for the stop/cancel state of the send circle.
     * @param {{size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function StopIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'currentColor',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('rect', { x: 3, y: 3, width: 10, height: 10, rx: 3 }))
    }

    /**
     * Local SVG matching the Host message action's regular copy-outline glyph.
     * @param {{size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function CopyIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('rect', {
        x: 1.52075, y: 4.07373, width: 10.3932, height: 10.3932, rx: 2,
        stroke: 'currentColor', strokeWidth: 1, vectorEffect: 'non-scaling-stroke',
      }),
      h('path', {
        d: 'M11.9792 1.53296C13.36 1.53296 14.4792 2.65225 14.4792 4.03296V9.42847C14.4792 10.3756 13.9521 11.1987 13.1755 11.6228V10.3298C13.3652 10.0787 13.4792 9.7674 13.4792 9.42847V4.03296C13.4792 3.20453 12.8077 2.53296 11.9792 2.53296H6.58374C6.27966 2.53301 5.99684 2.6235 5.7605 2.77905H4.42358C4.85652 2.03463 5.66056 1.53304 6.58374 1.53296H11.9792Z',
        fill: 'currentColor',
      }))
    }

    /**
     * Regular gauge-outline glyph matching the Host activity stat pill.
     * @param {{size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function GaugeIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 14
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('path', {
        d: 'M3.4041 13.096C2.49514 12.187 1.87614 11.0288 1.62537 9.76798C1.37459 8.50716 1.50331 7.20028 1.99525 6.01261C2.48719 4.82494 3.32025 3.80981 4.3891 3.09557C5.45795 2.38134 6.71458 2.00008 8.0001 2C9.28563 2.00008 10.5423 2.38134 11.6111 3.09557C12.68 3.80981 13.513 4.82494 14.005 6.01261C14.4969 7.20028 14.6256 8.50716 14.3748 9.76798C14.1241 11.0288 13.5051 12.187 12.5961 13.096',
        stroke: 'currentColor', strokeWidth: 1.1,
      }),
      h('path', { d: 'M8 8.49994L11.6114 4.88855', stroke: 'currentColor', strokeWidth: 1.1 }),
      h('path', {
        d: 'M8 9.75C8.69036 9.75 9.25 9.19036 9.25 8.5C9.25 7.80964 8.69036 7.25 8 7.25C7.30964 7.25 6.75 7.80964 6.75 8.5C6.75 9.19036 7.30964 9.75 8 9.75Z',
        fill: 'currentColor',
      }))
    }

    /**
     * Regular database-outline glyph matching the Host token usage stat pill.
     * @param {{size?: number}} props - icon props.
     * @returns {object} React element.
     */
    function DatabaseIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 14
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
      },
      h('path', {
        d: 'M13.1967 5.1869C13.7232 4.77378 14.0003 4.30517 14.0001 3.82819C14.0003 3.3512 13.7232 2.88259 13.1967 2.46947C12.6702 2.05635 11.9128 1.71328 11.0006 1.47475C10.0885 1.23621 9.05371 1.11062 8.00039 1.1106C6.94707 1.11057 5.9123 1.23612 5.00009 1.47461C4.08742 1.71301 3.32948 2.05604 2.80249 2.46919C2.2755 2.88235 1.99805 3.35106 1.99805 3.82819C1.99805 4.30531 2.2755 4.77402 2.80249 5.18718C3.32948 5.60033 4.08742 5.94336 5.00009 6.18176C5.9123 6.42025 6.94707 6.5458 8.00039 6.54578C9.05371 6.54575 10.0885 6.42016 11.0006 6.18163C11.9128 5.94309 12.6702 5.60002 13.1967 5.1869Z',
        stroke: 'currentColor', strokeWidth: 1.1,
      }),
      h('path', { d: 'M2 3.80371V11.7848', stroke: 'currentColor', strokeWidth: 1.1 }),
      h('path', { d: 'M14 3.80371V11.7848', stroke: 'currentColor', strokeWidth: 1.1 }),
      h('path', {
        d: 'M2 7.81396C2 8.60524 2.63214 9.36411 3.75736 9.92363C4.88258 10.4832 6.4087 10.7975 8 10.7975C9.5913 10.7975 11.1174 10.4832 12.2426 9.92363C13.3679 9.36411 14 8.60524 14 7.81396',
        stroke: 'currentColor', strokeWidth: 1.1,
      }),
      h('path', {
        d: 'M2 11.7847C2 12.6081 2.63214 13.3977 3.75736 13.98C4.88258 14.5622 6.4087 14.8893 8 14.8893C9.5913 14.8893 11.1174 14.5622 12.2426 13.98C13.3679 13.3977 14 12.6081 14 11.7847',
        stroke: 'currentColor', strokeWidth: 1.1,
      }))
    }

    /**
     * One attachment chip (or an editable image tile in the draft).
     * @param {{label: string, previewSrc?: string | null, previewLabel?: string, onPreview?: (event: object) => void, onRemove?: (event: object) => void, removeLabel?: string, disabled?: boolean}} props - chip props.
     * @returns {object} React element.
     */
    function AttachmentChip(props) {
      if (props.previewSrc) {
        return h('span', { className: 'dsh-agchat-draft-image' },
          h('button', {
            type: 'button',
            className: 'dsh-agchat-attachment-preview',
            title: props.previewLabel,
            'aria-label': props.previewLabel,
            onClick: props.onPreview,
          }, h('img', { className: 'dsh-agchat-attachment-thumb', src: props.previewSrc, alt: '', draggable: false })),
          props.onRemove === undefined ? null : h('button', {
            type: 'button',
            className: 'dsh-agchat-draft-image-remove',
            title: props.removeLabel,
            'aria-label': props.removeLabel,
            disabled: props.disabled === true,
            onClick: props.onRemove,
          }, h('span', null, h(CloseIcon, { size: 13 }))))
      }
      return h('span', { className: 'dsh-agchat-attachment' },
        h('span', null, props.label),
        props.onRemove === undefined
          ? null
          : h('button', {
            type: 'button',
            title: props.removeLabel,
            'aria-label': props.removeLabel,
            disabled: props.disabled === true,
            onClick: props.onRemove,
          }, '×'))
    }

    /**
     * Safe Markdown runtime for assistant text.
     *
     * The parser and React renderer live in the package-local chunk
     * `client.markdown.js` (built from `src/markdown.js`) and arrive through
     * `require.async`, so the base bundle stays plain JavaScript and Markdown
     * is fetched only when this page first renders a reply. Until the chunk
     * arrives, assistant text stays literal; every chunk failure also falls
     * back to literal text instead of breaking the transcript.
     */
    let markdownRenderer = null
    let markdownRequest = null
    const markdownListeners = new Set()

    /**
     * Subscribe to the Markdown renderer becoming available.
     * @param {() => void} listener - re-render callback.
     * @returns {() => void} unsubscribe.
     */
    function subscribeMarkdown(listener) {
      markdownListeners.add(listener)
      return () => {
        markdownListeners.delete(listener)
      }
    }

    /**
     * Load the Markdown chunk once and share the result across panels.
     * @returns {Promise<object | null>} renderer, or null when this loader has no chunk support.
     */
    function ensureMarkdownRenderer() {
      if (markdownRenderer !== null) return Promise.resolve(markdownRenderer)
      if (markdownRequest !== null) return markdownRequest
      if (typeof require !== 'function' || typeof require.async !== 'function') return Promise.resolve(null)
      markdownRequest = require.async('./client.markdown.js').then(module => {
        const render = module !== null && typeof module === 'object' && typeof module.renderMarkdown === 'function'
          ? module.renderMarkdown
          : null
        if (render === null) throw new Error('client.markdown.js exported no renderMarkdown')
        markdownRenderer = render
        for (const listener of markdownListeners) {
          try {
            listener()
          } catch {
            // One panel must not block the others.
          }
        }
        return render
      }).catch(() => null).then(result => {
        markdownRequest = null
        return result
      })
      return markdownRequest
    }

    /**
     * Assistant text: Markdown once the chunk is ready, literal text otherwise.
     * @param {{text: string, streaming?: boolean, markdown: ((text: string, options?: object) => Array<object | string>) | null, t: (key: string, params?: object) => string}} props - text props.
     * @returns {object} body element.
     */
    function AssistantText(props) {
      const attributes = {
        className: 'dsh-agchat-body',
        'data-streaming': props.streaming === true ? 'true' : undefined,
      }
      const render = props.markdown
      if (typeof render !== 'function') return h('div', attributes, props.text)
      let children
      try {
        children = render(props.text, { copyLabel: props.t('markdown.copy') })
      } catch {
        return h('div', attributes, props.text)
      }
      return h('div', { ...attributes, 'data-markdown': 'true' }, children)
    }

    /**
     * Copy one message's raw text with a short live-region receipt.
     *
     * The clipboard API is required; a missing API or a rejected write flips
     * the button to its failed state instead of silently doing nothing. The
     * timer is local to this button and cleared on unmount.
     * @param {{text: string, t: (key: string, params?: object) => string, label?: string}} props - raw text, translator and optional action label.
     * @returns {object} React element.
     */
    function CopyButton(props) {
      const { text, t } = props
      const idleLabel = typeof props.label === 'string' && props.label !== '' ? props.label : t('copy.message')
      const [state, setState] = useState('idle')
      const timerRef = useRef(0)
      useEffect(() => () => {
        if (timerRef.current !== 0) clearTimeout(timerRef.current)
      }, [])
      const copy = async () => {
        let next = 'copied'
        try {
          if (typeof navigator === 'undefined' || navigator.clipboard === undefined || typeof navigator.clipboard.writeText !== 'function') {
            throw new Error('clipboard unavailable')
          }
          await navigator.clipboard.writeText(text)
        } catch {
          next = 'failed'
        }
        setState(next)
        if (timerRef.current !== 0) clearTimeout(timerRef.current)
        timerRef.current = setTimeout(() => {
          timerRef.current = 0
          setState('idle')
        }, 1600)
      }
      const label = state === 'copied' ? t('copy.copied') : state === 'failed' ? t('copy.failed') : idleLabel
      return h('span', {
        className: 'dsh-agchat-copy-wrap',
        'data-copied': state === 'copied' ? 'true' : undefined,
      },
      h('button', {
        type: 'button',
        className: 'dsh-agchat-copy',
        'data-state': state === 'failed' ? 'failed' : undefined,
        'data-copied': state === 'copied' ? 'true' : undefined,
        title: label,
        'aria-label': label,
        onClick: () => { void copy() },
      }, state === 'copied' ? h(CheckIcon, { size: 14 }) : h(CopyIcon, { size: 16 })),
      h('span', { className: 'dsh-agchat-sr', role: 'status', 'aria-live': 'polite' }, state === 'idle' ? '' : label))
    }

    /**
     * Whether a text block can overflow its bounded scroll box.
     *
     * The transcript caps detail, diff and preview boxes; only content that can
     * actually scroll gets a tab stop so short rows do not flood the tab order.
     * @param {unknown} text - candidate text.
     * @param {number} [maxChars] - character threshold.
     * @param {number} [maxLines] - line threshold.
     * @returns {boolean} true when the block needs a focusable region.
     */
    function needsScrollRegion(text, maxChars = 420, maxLines = 8) {
      if (typeof text !== 'string') return false
      return text.length > maxChars || text.split('\n').length > maxLines
    }

    /**
     * Build attributes for one possibly scrollable block.
     * @param {string} className - element class.
     * @param {string} label - accessible region name.
     * @param {unknown} text - content that decides focusability.
     * @param {number} [maxChars] - character threshold.
     * @param {number} [maxLines] - line threshold.
     * @returns {object} React element attributes.
     */
    function scrollRegionAttributes(className, label, text, maxChars = 420, maxLines = 8) {
      const attributes = className === '' ? {} : { className }
      if (needsScrollRegion(text, maxChars, maxLines)) {
        attributes.tabIndex = 0
        attributes.role = 'region'
        attributes['aria-label'] = label
      }
      return attributes
    }

    // #region plan-dock
    /**
     * Bounded checklist progress for one plan document.
     *
     * A Markdown document carries no checklist, so it reports an empty
     * progress instead of pretending every step is done.
     * @param {object} plan - normalized plan document.
     * @returns {{done: number, total: number, percent: number, complete: boolean}} progress facts.
     */
    function planProgressOf(plan) {
      const { done, total } = planTotals([plan])
      return {
        done,
        total,
        percent: total === 0 ? 0 : Math.round((done / total) * 100),
        complete: total > 0 && done === total,
      }
    }

    /**
     * Choose the one plan the composer dock shows.
     *
     * Prefer a streaming turn with a plan. Otherwise only a completed
     * checklist from the latest agent turn stays; do not revive an older plan
     * when a new turn has already started. History never shows a dock.
     * @param {Array<object>} transcript - live transcript entries.
     * @param {{history?: boolean, stale?: boolean}} [options] - history and stale snapshot flags.
     * @returns {{plan: object, progress: object, currentEntry: object|null, streaming: boolean, entryId: string} | null} docked plan facts, or null.
     */
    function dockedPlan(transcript, options = {}) {
      if (options?.history === true) return null
      const entries = Array.isArray(transcript) ? transcript : []
      const entry = entries.findLast(candidate => candidate?.kind === 'agent' && candidate.streaming === true
        && Array.isArray(candidate.plans) && candidate.plans.length > 0)
        ?? entries.findLast(candidate => candidate?.kind === 'agent')
      if (entry === undefined) return null
      const plans = Array.isArray(entry.plans)
        ? entry.plans.filter(plan => plan !== null && typeof plan === 'object')
        : []
      if (plans.length === 0) return null
      const plan = plans[plans.length - 1]
      const streaming = entry.streaming === true
      const progress = planProgressOf(plan)
      if ((!streaming || options.stale === true) && !progress.complete) return null
      const currentEntry = plan.type === 'markdown' || !Array.isArray(plan.entries) ? null
        : plan.entries.find(step => step?.status === 'in_progress')
          ?? plan.entries.find(step => step?.status === 'pending') ?? null
      return { plan, progress, currentEntry, streaming: streaming && options.stale !== true, entryId: typeof entry.id === 'string' ? entry.id : '' }
    }

    /**
     * Count a plan collection's checklist progress.
     * @param {Array<object>} plans - plan documents from a turn.
     * @returns {{done: number, total: number}} bounded counts.
     */
    function planTotals(plans) {
      let done = 0
      let total = 0
      for (const plan of plans) {
        if (plan?.type === 'markdown') continue
        const entries = Array.isArray(plan?.entries) ? plan.entries : []
        total += entries.length
        done += entries.filter(entry => entry?.status === 'completed').length
      }
      return { done, total }
    }

    /**
     * One read-only plan: a checklist or a Markdown document.
     *
     * Plans come only from the agent's own `plan`/`plan_update` notifications;
     * the page never edits, approves or persists one as a permission choice.
     * `latestOnly` keeps just the newest document and `initiallyOpen` unfolds
     * it on mount, so a turn can show one plan row that expands on request.
     * @param {{plans: Array<object>, t: Function, initiallyOpen?: boolean, latestOnly?: boolean}} props - plan documents, translator and disclosure settings.
     * @returns {object | null} React element, or null when there is no plan.
     */
    function PlanList(props) {
      const { plans, t } = props
      if (!Array.isArray(plans) || plans.length === 0) return null
      const documents = props.latestOnly === true ? plans.slice(-1) : plans
      const open = props.initiallyOpen === true ? true : undefined
      return h('div', { className: 'dsh-agchat-plans' },
        documents.map((plan, index) => {
          const key = typeof plan?.planId === 'string' && plan.planId !== '' ? plan.planId : `plan-${index}`
          const chevron = h('span', { className: 'dsh-agchat-plan-chevron', 'aria-hidden': 'true' }, '▸')
          if (plan?.type === 'markdown') {
            return h('details', { key, className: 'dsh-agchat-plan', 'data-type': 'markdown', open },
              h('summary', { className: 'dsh-agchat-plan-head' },
                chevron,
                h('span', { className: 'dsh-agchat-plan-title' }, t('plan.markdown')),
                typeof plan.path === 'string' && plan.path !== ''
                  ? h('code', { className: 'dsh-agchat-plan-path', title: plan.path }, plan.path)
                  : null),
              planEntries(plan, key, t))
          }
          const progress = planProgressOf(plan)
          return h('details', { key, className: 'dsh-agchat-plan', 'data-type': 'items', open },
            h('summary', { className: 'dsh-agchat-plan-head' },
              chevron,
              h('span', { className: 'dsh-agchat-plan-title' }, t('plan.title')),
              h('span', { className: 'dsh-agchat-plan-count' },
                t('plan.summary', { done: progress.done, total: progress.total }))),
            planEntries(plan, key, t))
        }))
    }

    /**
     * One plan's body: a literal Markdown document or the checklist rows.
     *
     * The document is shown as pre-wrapped text, never parsed as Markdown, so
     * nothing the agent put in a plan can turn into active content.
     * @param {object} plan - normalized plan document.
     * @param {string} key - stable plan key, also the row key prefix.
     * @param {Function} t - translator.
     * @returns {object} React element.
     */
    function planEntries(plan, key, t) {
      if (plan?.type === 'markdown') {
        return h('pre', scrollRegionAttributes('dsh-agchat-plan-document', t('plan.markdown'), plan.content), plan.content)
      }
      const entries = Array.isArray(plan?.entries) ? plan.entries : []
      if (entries.length === 0) return h('p', { className: 'dsh-agchat-plan-empty' }, t('plan.empty'))
      return h('ul', { className: 'dsh-agchat-plan-list' },
        entries.map((entry, entryIndex) => h('li', {
          key: `${key}-${entryIndex}`,
          'data-status': entry.status,
          'data-priority': entry.priority,
        },
        h('span', { className: 'dsh-agchat-plan-mark', 'aria-hidden': 'true' },
          entry.status === 'completed' ? '✓' : entry.status === 'in_progress' ? '◐' : '○'),
        h('span', { className: 'dsh-agchat-plan-entry' }, entry.content),
        h('span', { className: 'dsh-agchat-sr' },
          t(`plan.status.${entry.status === 'in_progress' || entry.status === 'completed' ? entry.status : 'pending'}`)))))
    }

    /**
     * The compact plan row pinned above the composer.
     *
     * One line carries the current step, a step counter and a progress
     * bar; the checklist stays folded until the row is opened, so a long plan
     * never pushes the composer out of view. The dock is the composer's only
     * plan view: the transcript keeps its own turn-local copy. The row keys on
     * `planId`, so a different plan remounts it folded instead of inheriting
     * the previous plan's open state.
     * @param {{plan: object, progress: object, currentEntry: object|null, streaming: boolean, t: Function}} props - docked plan facts.
     * @returns {object} React element.
     */
    function PlanDock(props) {
      const { plan, progress, currentEntry, streaming, t } = props
      const markdown = plan?.type === 'markdown'
      const key = typeof plan?.planId === 'string' && plan.planId !== '' ? plan.planId : 'plan'
      const done = Number.isFinite(progress?.done) ? progress.done : 0
      const total = Number.isFinite(progress?.total) ? progress.total : 0
      const percent = Number.isFinite(progress?.percent) ? progress.percent : 0
      const complete = progress?.complete === true
      const counted = !markdown && total > 0
      const progressLabel = counted ? t('plan.dock.progress', { done, total, percent }) : ''
      const title = complete ? t('plan.dock.complete')
        : currentEntry?.content ? t('plan.dock.current', { step: currentEntry.content })
          : t(markdown ? 'plan.markdown' : 'plan.title')
      return h('details', {
        key,
        className: 'dsh-agchat-plan-dock',
        'data-plan-dock': 'true',
        'data-type': markdown ? 'markdown' : 'items',
        'data-streaming': streaming ? 'true' : undefined,
        'data-complete': complete ? 'true' : undefined,
      },
      h('summary', { className: 'dsh-agchat-plan-dock-row', title: t('plan.dock.expand') },
        h('span', { className: 'dsh-agchat-plan-dock-mark', 'data-active': streaming && !complete ? 'true' : undefined, 'aria-hidden': 'true' }, complete ? '✓' : '◐'),
        h('span', { className: 'dsh-agchat-plan-dock-title', title }, title),
        counted ? h('span', { className: 'dsh-agchat-plan-dock-count', 'aria-hidden': 'true' }, `${done}/${total}`) : null,
        h('span', { className: 'dsh-agchat-plan-chevron', 'aria-hidden': 'true' }, '▸'),
        progressLabel === '' ? null : h('span', { className: 'dsh-agchat-sr' }, progressLabel),
        counted ? h('span', { className: 'dsh-agchat-plan-dock-bar', 'aria-hidden': 'true' },
          h('span', { className: 'dsh-agchat-plan-dock-fill', style: { width: `${percent}%` } })) : null),
      planEntries(plan, key, t))
    }
    // #endregion plan-dock

    /**
     * One tool detail; a long or multi-line value collapses inside the same
     * tool card instead of stretching the transcript.
     * @param {{text: string, t: Function}} props - detail text and translator.
     * @returns {object} React element.
     */
    function ToolDetail(props) {
      const { text, t } = props
      // 180 px of 11 px/1.5 text is roughly ten lines; fold at nine so the
      // summary never describes a box that is already clipping its content.
      const long = needsScrollRegion(text, 420, 9)
      if (!long) return h('div', { className: 'dsh-agchat-tool-detail' }, text)
      return h('details', { className: 'dsh-agchat-tool-detail-fold' },
        h('summary', { className: 'dsh-agchat-tool-detail-more' }, t('tools.detail.more')),
        h('div', scrollRegionAttributes('dsh-agchat-tool-detail', t('tools.detail.label'), text, 420, 9), text))
    }

    /**
     * Compact added and removed line counts for one computed diff.
     *
     * The counts come from the same shared result the diff body renders, so a
     * file chip and a diff card never disagree. A preview the Host had to
     * truncate is marked partial instead of presenting preview counts as the
     * whole change.
     * @param {{result: {added: number, removed: number, exact: boolean} | null, t: Function}} props - shared diff result and translator.
     * @returns {object | null} counts element, or null when there is nothing to count.
     */
    function DiffStats(props) {
      const { result, t } = props
      if (result === null || result === undefined) return null
      const added = Number.isInteger(result.added) && result.added > 0 ? result.added : 0
      const removed = Number.isInteger(result.removed) && result.removed > 0 ? result.removed : 0
      if (added === 0 && removed === 0) return null
      const partial = result.exact !== true
      const label = partial
        ? t('tools.diff.statsPartial', { added, removed })
        : t('tools.diff.statsAria', { added, removed })
      return h('span', {
        className: 'dsh-agchat-diff-stats',
        'data-partial': partial ? 'true' : undefined,
        title: label,
      },
      added === 0 ? null : h('span', { className: 'dsh-agchat-diff-stat-add', 'aria-hidden': 'true' }, `+${added}`),
      removed === 0 ? null : h('span', { className: 'dsh-agchat-diff-stat-del', 'aria-hidden': 'true' }, `−${removed}`),
      h('span', { className: 'dsh-agchat-sr' }, label))
    }

    /**
     * One read-only diff reported by a tool call.
     *
     * The body is an aligned, context-folded line diff so an edit stays
     * readable without expanding the unchanged file. A preview too large to
     * align falls back to the two bounded panes instead of a guessed order,
     * and a fold expands on request, so hidden lines never sit in the DOM.
     * @param {{diff: object, t: Function, detailsRef?: Function, initiallyOpen?: boolean, position?: string}} props - diff and disclosure settings.
     * @returns {object} React element.
     */
    function ToolDiff(props) {
      const { diff, t, detailsRef, initiallyOpen, position } = props
      const [openFolds, setOpenFolds] = useState(() => new Set())
      const result = getToolLineDiff(diff)
      const toggleFold = (key) => {
        setOpenFolds(current => {
          const next = new Set(current)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }
      const renderRow = (row, key) => {
        if (row.kind !== 'fold') {
          return h('div', { key, className: 'dsh-agchat-diff-line', 'data-kind': row.kind },
            h('span', { className: 'dsh-agchat-diff-mark', 'aria-hidden': 'true' },
              row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '),
            h('span', { className: 'dsh-agchat-diff-text' }, row.text === '' ? ' ' : row.text))
        }
        const expanded = openFolds.has(key)
        const range = { count: row.count, from: row.newStart, to: row.newEnd }
        return h(React.Fragment, { key },
          h('button', {
            type: 'button',
            className: 'dsh-agchat-diff-fold',
            'data-expanded': String(expanded),
            'aria-expanded': expanded,
            title: t(expanded ? 'tools.diff.foldHide' : 'tools.diff.foldShow', range),
            onClick: () => toggleFold(key),
          }, t(expanded ? 'tools.diff.foldHide' : row.count === 1 ? 'tools.diff.foldOne' : 'tools.diff.fold', range)),
          expanded ? row.hidden.map((line, offset) => renderRow(line, `${key}:${offset}`)) : null)
      }
      const shownText = result === null
        ? ''
        : result.rows.map(row => (typeof row.text === 'string' ? row.text : '')).join('\n')
      return h('details', { className: 'dsh-agchat-tool-diff', ref: detailsRef, open: initiallyOpen ? true : undefined },
        h('summary', { className: 'dsh-agchat-diff-path' }, h('code', null, diff.path),
          position === undefined ? null : ` · ${position}`,
          diff.truncated === true ? ` · ${t('tools.diff.truncated')}` : null,
          h(DiffStats, { result, t })),
        h('div', { className: 'dsh-agchat-diff-body' },
          result === null
            ? [
              h('div', { key: 'before', className: 'dsh-agchat-diff-label' },
                t(diff.oldText === null ? 'tools.diff.newFile' : 'tools.diff.before')),
              diff.oldText === null || typeof diff.oldText !== 'string' ? null
                : h('pre', { key: 'old', ...scrollRegionAttributes('dsh-agchat-diff-old', t('tools.diff.before'), diff.oldText, 320, 7) },
                  diff.oldText),
              h('div', { key: 'after', className: 'dsh-agchat-diff-label' }, t('tools.diff.after')),
              h('pre', { key: 'new', ...scrollRegionAttributes('dsh-agchat-diff-new', t('tools.diff.after'), diff.newText, 320, 7) },
                diff.newText),
            ]
            : h('div', {
              ...scrollRegionAttributes('dsh-agchat-diff-lines', t('tools.diff.changes'), shownText, 320, 13),
            }, result.rows.map((row, index) => renderRow(row, index)))))
    }

    /**
     * One compact row for a turn's status, duration, reasoning and tools.
     * @param {{tools: Array<object>, plans: Array<object>, thought: string, streaming: boolean, status: string, waiting: boolean, elapsed: number|null, t: Function}} props - row data.
     * @returns {object} React element.
     */
    function ToolCallList(props) {
      const { tools, thought, streaming, status, waiting, elapsed, stopReason, approvalReceipts, t, onOpenRuntime,
        open, setOpen, activityJump, onActivityJump, onRevealActivity } = props
      const diffNodes = useRef(new Map())
      const toolNodes = useRef(new Map())
      const lastActivityJump = useRef(null)
      // An external jump opens the group first; focus and scroll only after
      // React commits the disclosure so the destination has a layout box.
      useLayoutEffect(() => {
        if (!open || activityJump === null || lastActivityJump.current === activityJump) return
        lastActivityJump.current = activityJump
        if (activityJump.kind === 'diff') {
          jumpToDiff(activityJump.target)
        } else {
          const node = toolNodes.current.get(activityJump.target)
          if (node === undefined) return
          node.focus({ preventScroll: true })
          onRevealActivity(node)
        }
      }, [open, activityJump])
      const plans = Array.isArray(props.plans) ? props.plans : []
      const hasReceipts = Array.isArray(approvalReceipts) && approvalReceipts.length > 0
      const subagentCount = tools.reduce((total, tool) => {
        const meta = tool !== null && typeof tool === 'object' ? tool.subagent : null
        if (meta === null || typeof meta !== 'object') return total
        return total + (Number.isInteger(meta.count) && meta.count > 0 ? Math.min(meta.count, 64) : 1)
      }, 0)
      const tones = tools.map(tool => toolStatusTone(tool.status))
      const unsuccessfulCount = tones.filter(tone => tone === 'error').length
      const fileDiffs = indexToolDiffs(tools)
      const omittedDiffs = tools.some(tool => tool.diffsTruncated === true)
      const diffPositions = new Map()
      for (const targets of fileDiffs.values()) {
        if (targets.length > 1) targets.forEach((target, index) => diffPositions.set(target, `${index + 1}/${targets.length}`))
      }
      const count = tools.length > 0 ? t('tools.summary', { count: tools.length }) : ''
      const totals = planTotals(plans)
      const planProgress = plans.length === 0
        ? ''
        : totals.total > 0
          ? `${t('plan.title')} ${t('plan.summary', { done: totals.done, total: totals.total })}`
          : t('plan.title')
      const endedCleanly = stopReason === null || stopReason === undefined || stopReason === 'end_turn'
      const base = [status, count].filter(Boolean).join(' · ')
        || (plans.length > 0 ? '' : thought ? t('thinking') : (endedCleanly || hasReceipts) ? t('activity.done') : '')
      if (base === '' && planProgress === '') return null
      const summary = unsuccessfulCount > 0 ? t('tools.unsuccessful', { summary: base || planProgress, count: unsuccessfulCount }) : (base || planProgress)
      const duration = Number.isFinite(elapsed) ? formatDurationMs(elapsed) : null
      const label = base === '' ? null : h('span', { className: 'dsh-agchat-activity-label', title: summary },
        streaming ? h('span', { role: 'status' }, status) : base,
        streaming && count ? ` · ${count}` : null)
      const planChip = planProgress === ''
        ? null
        : h('span', { className: 'dsh-agchat-activity-plan', title: planProgress }, planProgress)
      const subagentChip = subagentCount === 0
        ? null
        : h('button', {
          type: 'button',
          className: 'dsh-agchat-activity-subagents',
          title: t('subagents.badge.title'),
          // The badge sits inside the activity summary, whose own click toggles
          // the details; stop the bubble so opening the panel is one action.
          onClick: typeof onOpenRuntime === 'function'
            ? (event) => {
              event.preventDefault()
              event.stopPropagation()
              onOpenRuntime()
            }
            : undefined,
        }, t('subagents.badge', { count: subagentCount }))
      const line = h('span', { className: 'dsh-agchat-activity-line' }, label, planChip, subagentChip,
        fileDiffs.size === 0 ? null : h('span', { className: 'dsh-agchat-activity-diff-count' },
          fileDiffs.size === 1 ? t('tools.diff.countOne') : t('tools.diff.count', { count: fileDiffs.size })),
        duration ? h('span', { className: 'dsh-agchat-activity-time' }, duration) : null)
      if (tools.length === 0 && !thought && plans.length === 0 && !hasReceipts) {
        return h('div', { className: 'dsh-agchat-tools-summary dsh-agchat-activity-static' }, line)
      }
      function jumpToDiff(target) {
        const node = diffNodes.current.get(target)
        if (node === undefined) return
        node.open = true
        node.firstElementChild?.focus({ preventScroll: true })
        onRevealActivity(node.firstElementChild ?? node)
      }
      const diffIndex = fileDiffs.size === 0 ? null : h('details', { className: 'dsh-agchat-tool-diff' },
        h('summary', { className: 'dsh-agchat-diff-path' }, t('tools.diff.files', { count: fileDiffs.size })),
        h('ul', { className: 'dsh-agchat-diff-index-list' }, [...fileDiffs].map(([path, targets]) =>
          h('li', { key: path },
            targets.length > 1 ? h('code', null, path) : null,
            targets.map((target, index) => h('button', {
              type: 'button', className: 'dsh-agchat-button', key: target,
              'aria-label': targets.length === 1 ? t('tools.diff.jump', { path })
                : t('tools.diff.jumpNumbered', { path, number: index + 1 }),
              onClick: () => jumpToDiff(target),
            }, targets.length === 1 ? h('code', null, path) : String(index + 1)))))))
      const cards = h('div', { className: 'dsh-agchat-tools' },
        tools.map((tool, index) => {
          const kindMark = TOOL_KIND_MARKS.get(tool.kind)
          const hasKind = typeof tool.kind === 'string' && tool.kind !== ''
          const status = typeof tool.status === 'string' ? tool.status.trim() : ''
          const statusLabel = TOOL_STATUS_LABELS.get(status.toLowerCase())
          const locations = Array.isArray(tool.locations) ? tool.locations : []
          const toolDuration = formatToolDuration(tool, streaming && tones[index] === 'running')
          const hasMeta = status !== '' || toolDuration !== null
          return h('div', {
            className: 'dsh-agchat-tool',
            key: tool.toolCallId,
            'data-tone': tones[index],
            tabIndex: -1,
            ref: node => {
              if (node === null) toolNodes.current.delete(tool.toolCallId)
              else toolNodes.current.set(tool.toolCallId, node)
            },
          },
          h('div', {
            className: 'dsh-agchat-tool-head',
            'data-kind': hasKind ? 'true' : undefined,
            'data-meta': hasMeta ? 'true' : undefined,
          },
          !hasKind ? null : h('span', { className: 'dsh-agchat-tool-kind', title: kindMark === undefined ? tool.kind : undefined },
            kindMark === undefined ? null : h('span', { 'aria-hidden': 'true' }, `${kindMark} `),
            kindMark === undefined ? tool.kind : t(`tools.kind.${tool.kind}`)),
          h('span', { className: 'dsh-agchat-tool-title', 'data-command': tool.kind === 'execute' ? 'true' : undefined },
            tool.title === '' ? tool.toolCallId : tool.title),
          !hasMeta ? null : h('span', { className: 'dsh-agchat-tool-meta' },
            status === '' ? null : h('span', { className: 'dsh-agchat-tool-status', title: statusLabel === undefined ? status : undefined },
              statusLabel === undefined ? null : h('span', { 'aria-hidden': 'true' }, `${TOOL_STATUS_MARKS[statusLabel]} `),
              statusLabel === undefined ? status : t(`tools.status.${statusLabel}`)),
            toolDuration === null ? null : h('span', {
              className: 'dsh-agchat-tool-time',
              title: t('tools.duration', { duration: toolDuration }),
            }, h('span', { className: 'dsh-agchat-sr' }, t('tools.duration', { duration: toolDuration })),
            h('span', { 'aria-hidden': 'true' }, toolDuration)))),
          renderAutoReview(tool.autoReview, t),
          locations.length === 0 ? null : h('ul', { className: 'dsh-agchat-tool-locations', 'aria-label': t('tools.locations') },
            locations.map(({ path, line }, index) => h('li', { key: index },
              h('code', null, Number.isInteger(line) ? `${path}:${line}` : path)))),
          tool.detail === '' || tool.detail === undefined
            ? null
            : h(ToolDetail, { text: tool.detail, t }),
          Array.isArray(tool.diffs) && tool.diffs.length > 0
            ? h('div', { className: 'dsh-agchat-tool-diffs' },
              tool.diffs.map((diff, diffIndex) => {
                const target = toolDiffTarget(tool.toolCallId, diffIndex)
                return h(ToolDiff, { key: target, diff, t, position: diffPositions.get(target), detailsRef: node => {
                  if (node === null) diffNodes.current.delete(target)
                  else diffNodes.current.set(target, node)
                } })
              }))
            : null)
        }))
      const disclosure = h('details', {
        className: 'dsh-agchat-tools-group',
        open,
        'data-running': streaming && !waiting ? 'true' : undefined,
        'data-unsuccessful': unsuccessfulCount > 0 ? 'true' : undefined,
      },
      h('summary', {
        className: 'dsh-agchat-tools-summary',
        // Native summary keyboard activation also fires click. Programmatic
        // open changes fire toggle instead and must not become a user choice.
        onClick: (event) => {
          event.preventDefault()
          setOpen(!open)
        },
      }, line),
      diffIndex,
      omittedDiffs ? h('div', { className: 'dsh-agchat-diff-truncated' }, t('tools.diff.omitted')) : null,
       plans.length === 0 ? null : h(PlanList, { plans, t, initiallyOpen: plans.length === 1 }),
      thought ? h('div', { className: 'dsh-agchat-activity-thought' }, thought) : null,
      hasReceipts ? h('div', { className: 'dsh-agchat-receipts' }, approvalReceipts) : null,
       tools.length === 0 ? null : cards)
      let fileChips = null
      if (!streaming && fileDiffs.size > 0) {
        const diffsByTarget = new Map()
        const names = new Map()
        const nameCounts = new Map()
        for (const path of fileDiffs.keys()) {
          const name = path.split(/[\\/]/).at(-1) || path
          names.set(path, name)
          nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
        }
        for (const tool of tools) {
          if (Array.isArray(tool.diffs)) {
            tool.diffs.forEach((diff, index) => diffsByTarget.set(toolDiffTarget(tool.toolCallId, index), diff))
          }
        }
        fileChips = h('ul', { className: 'dsh-agchat-file-chips', 'aria-label': t('tools.diff.files', { count: fileDiffs.size }) },
          [...fileDiffs].map(([path, targets]) => {
            // The activity index retains all edits; the shortcut opens the
            // latest reported diff and shows counts for that exact version.
            const target = targets.at(-1)
            const name = names.get(path)
            const label = nameCounts.get(name) === 1 ? name : path
            return h('li', { key: path }, h('button', {
              type: 'button', className: 'dsh-agchat-activity-jump',
              title: path,
              onClick: () => onActivityJump('diff', target),
            }, h('code', { className: 'dsh-agchat-activity-jump-label', 'aria-hidden': 'true' }, label),
            h('span', { className: 'dsh-agchat-sr' }, t('tools.diff.jump', { path })),
            h(DiffStats, { result: getToolLineDiff(diffsByTarget.get(target)), t })))
          }))
      }
      return h(React.Fragment, null, disclosure, fileChips)
    }

    /** Read-only agent details and the choices offered for one request. */
    function PermissionCard({ permission, t, disabled, choose }) {
      const tool = permission.toolCall
      const locations = Array.isArray(tool.locations) ? tool.locations : []
      const diffs = Array.isArray(tool.diffs) ? tool.diffs : []
      const incompletePreview = tool.diffsTruncated === true || diffs.some(diff => diff.truncated === true)
      const previewNoteId = useId()
      const hasPreviewNote = incompletePreview || diffs.length > 1
      const kind = typeof tool.kind === 'string' ? tool.kind.trim().toLowerCase() : ''
      return h('div', { className: 'dsh-agchat-permission', role: 'group', 'aria-label': t('permission.title') },
        h('div', { className: 'dsh-agchat-permission-info', tabIndex: 0 },
          h('div', { className: 'dsh-agchat-permission-title', role: 'status' }, t('permission.title')),
          renderAutoReview(tool.autoReview, t),
          h('div', { className: 'dsh-agchat-permission-body' },
            t('permission.body', { title: tool.title || tool.toolCallId }),
            kind ? h('div', null, t('permission.kind', { kind: TOOL_KIND_MARKS.has(kind) ? t(`tools.kind.${kind}`) : tool.kind })) : null,
            locations.length === 0
              ? (tool.detail || diffs.length > 0 ? null : h('div', null, t('permission.target')))
              : h('ul', null, locations.map(({ path, line }, index) => h('li', { key: index },
                h('code', null, line === null ? path : path + ':' + line)))),
            tool.detail ? h('pre', null, tool.detail) : null,
            diffs.length > 0 ? h('div', { className: 'dsh-agchat-tool-diffs' },
              h('div', null, t('permission.diffCount', { count: diffs.length })),
              diffs.map((diff, index) => h(ToolDiff, {
                key: `${permission.id}-${index}`, diff, t,
                position: diffs.length > 1 ? t('permission.diffPosition', { index: index + 1, count: diffs.length }) : undefined,
                initiallyOpen: index === 0,
              }))) : null)),
        hasPreviewNote ? h('div', {
          id: previewNoteId,
          className: 'dsh-agchat-permission-preview-note',
          'data-incomplete': incompletePreview ? 'true' : undefined,
        },
          incompletePreview ? `${t('permission.diffIncomplete')} ` : null,
          t('permission.diffWholeOperation')) : null,
        h('div', { className: 'dsh-agchat-permission-actions' },
          permission.options.map(option => h('button', {
            key: option.optionId,
            type: 'button',
            className: 'dsh-agchat-button',
            'aria-describedby': hasPreviewNote ? previewNoteId : undefined,
            disabled,
            onClick: () => choose(option.optionId),
          }, option.name)),
          h('button', {
            type: 'button', className: 'dsh-agchat-button', disabled,
            onClick: () => choose(null),
          }, t('permission.cancel'))))
    }

    /**
     * Build initial form state from an ACP `elicitation/create` schema.
     * @param {Array<object>} fields - normalized fields.
     * @returns {Record<string, unknown>} initial field values.
     */
    function initialElicitationValues(fields) {
      const initial = {}
      if (!Array.isArray(fields)) return initial
      for (const field of fields) {
        if (field.kind === 'multi_select') {
          initial[field.name] = Array.isArray(field.defaultValue) ? [...field.defaultValue] : []
        } else if (field.defaultValue !== null && field.defaultValue !== undefined) {
          initial[field.name] = field.defaultValue
        } else if (field.kind === 'text' || field.kind === 'number' || field.kind === 'integer') {
          initial[field.name] = ''
        }
      }
      return initial
    }

    /**
     * Accept only an absolute HTTPS address for one URL-mode elicitation card.
     *
     * The host validates the address before it reaches the page; this second
     * check keeps a stale or hand-crafted snapshot from making the page open a
     * downgraded or credentialed URL. It never fetches or prefetches anything.
     * @param {unknown} value - `elicitation.url`.
     * @returns {string | null} the normalized HTTPS address, or null when unsafe.
     */
    function elicitationHttpsUrl(value) {
      if (typeof value !== 'string' || value === '' || value.length > 2048) return null
      try {
        const parsed = new URL(value)
        if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null
        return parsed.href
      } catch {
        return null
      }
    }

    /**
     * Interactive card for an ACP `elicitation/create` form prompt.
     * Renders single-select and multi-select choices as DSH-style clickable cards.
     * @param {{elicitation: object, t: Function, disabled: boolean, respond: (payload: object) => void}} props - card props.
     * @returns {object} React element.
     */
    function ElicitationCard({ elicitation, t, disabled, respond }) {
      const fields = Array.isArray(elicitation.fields) ? elicitation.fields : []
      const [values, setValues] = useState(() => initialElicitationValues(fields))
      const [localError, setLocalError] = useState(null)

      useEffect(() => {
        setValues(initialElicitationValues(fields))
        setLocalError(null)
      }, [elicitation.id])

      const isSingleQuickCard = fields.length === 1 && fields[0].kind === 'single_select'
      const titleText = elicitation.title || t('elicitation.title')
      const showMessage = typeof elicitation.message === 'string' && elicitation.message !== '' && elicitation.message !== titleText

      if (elicitation.mode === 'url') {
        const href = elicitationHttpsUrl(elicitation.url)
        const host = typeof elicitation.host === 'string' && elicitation.host !== '' ? elicitation.host : ''
        return h('div', {
          className: 'dsh-agchat-elicitation dsh-agchat-elicitation-url',
          role: 'group',
          'aria-label': t('elicitation.url.title'),
        },
        h('div', { className: 'dsh-agchat-qcard-head' },
          h('div', { className: 'dsh-agchat-qcard-heading' },
            h('div', { className: 'dsh-agchat-qcard-title', role: 'status' }, t('elicitation.url.title')),
            typeof elicitation.message === 'string' && elicitation.message !== ''
              ? h('div', { className: 'dsh-agchat-qcard-subtitle' }, elicitation.message)
              : null,
            h('div', { className: 'dsh-agchat-elicitation-host-row' },
              h('span', { className: 'dsh-agchat-elicitation-host-label' }, t('elicitation.url.host')),
              h('span', {
                className: 'dsh-agchat-elicitation-host',
                'data-suspicious': elicitation.suspicious === true ? 'true' : undefined,
              }, host === '' ? String(elicitation.hostname ?? '') : host)),
            h('div', { className: 'dsh-agchat-elicitation-address-label' }, t('elicitation.url.address')),
            h('code', { className: 'dsh-agchat-elicitation-address' }, href ?? String(elicitation.url ?? '')))),
        elicitation.completed === true
          ? h('div', { className: 'dsh-agchat-elicitation-completed', role: 'status' }, t('elicitation.url.completed'))
          : null,
        href === null
          ? h('div', { className: 'dsh-agchat-elicitation-warning', role: 'alert' }, t('elicitation.url.invalid'))
          : elicitation.suspicious === true
            ? h('div', { className: 'dsh-agchat-elicitation-warning', role: 'alert' }, t('elicitation.url.punycode'))
            : null,
        h('div', { className: 'dsh-agchat-qcard-actions' },
          h('button', {
            type: 'button',
            className: 'dsh-agchat-button',
            'data-variant': 'primary',
            disabled: disabled || href === null,
            onClick: () => respond({ action: 'accept' }),
          }, t('elicitation.url.continue')),
          disabled || href === null ? null : h('a', {
            className: 'dsh-agchat-button', href, target: '_blank', rel: 'noopener noreferrer',
          }, t('elicitation.url.open')),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-button',
            disabled,
            onClick: () => respond({ action: 'decline' }),
          }, t('elicitation.decline')),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-button',
            disabled,
            onClick: () => respond({ action: 'cancel' }),
          }, t('elicitation.cancel'))))
      }

      const setField = (name, nextValue) => {
        setLocalError(null)
        setValues(current => ({ ...current, [name]: nextValue }))
      }

      const toggleMulti = (name, optionValue) => {
        setLocalError(null)
        setValues(current => {
          const prev = Array.isArray(current[name]) ? current[name] : []
          const exists = prev.includes(optionValue)
          return {
            ...current,
            [name]: exists ? prev.filter(item => item !== optionValue) : [...prev, optionValue],
          }
        })
      }

      const submitForm = () => {
        const content = {}
        for (const field of fields) {
          const val = values[field.name]
          if (field.kind === 'single_select') {
            if (typeof val !== 'string' || val === '') {
              if (field.required) { setLocalError(t('error.elicitation-invalid')); return }
              continue
            }
            content[field.name] = val
          } else if (field.kind === 'multi_select') {
            const selected = Array.isArray(val) ? val : []
            if (selected.length === 0 && (field.required || (field.minItems !== null && field.minItems > 0))) {
              setLocalError(t('error.elicitation-invalid'))
              return
            }
            if (field.minItems !== null && selected.length < field.minItems) {
              setLocalError(t('error.elicitation-invalid'))
              return
            }
            if (field.maxItems !== null && selected.length > field.maxItems) {
              setLocalError(t('error.elicitation-invalid'))
              return
            }
            if (selected.length > 0 || field.required) content[field.name] = selected
          } else if (field.kind === 'boolean') {
            if (typeof val !== 'boolean') {
              if (field.required) { setLocalError(t('error.elicitation-invalid')); return }
              continue
            }
            content[field.name] = val
          } else if (field.kind === 'number' || field.kind === 'integer') {
            const raw = typeof val === 'number' ? String(val) : (typeof val === 'string' ? val.trim() : '')
            if (raw === '') {
              if (field.required) { setLocalError(t('error.elicitation-invalid')); return }
              continue
            }
            const parsed = Number(raw)
            if (!Number.isFinite(parsed) || (field.kind === 'integer' && !Number.isInteger(parsed))) {
              setLocalError(t('error.elicitation-invalid'))
              return
            }
            content[field.name] = parsed
          } else if (field.kind === 'text') {
            const raw = typeof val === 'string' ? val : ''
            if (raw.trim() === '') {
              if (field.required) { setLocalError(t('error.elicitation-invalid')); return }
              continue
            }
            content[field.name] = raw
          }
        }
        setLocalError(null)
        respond({ action: 'accept', content })
      }

      const renderOptionCard = (option, selected, kind, onSelect) => h('button', {
        key: option.value,
        type: 'button',
        className: 'dsh-agchat-qcard-option',
        'data-selected': selected ? 'true' : undefined,
        role: kind === 'multi' ? 'checkbox' : 'radio',
        'aria-checked': selected ? 'true' : 'false',
        disabled,
        onClick: onSelect,
      },
      h('span', { className: 'dsh-agchat-qcard-indicator', 'data-kind': kind, 'aria-hidden': 'true' },
        selected ? h(CheckIcon, { size: 11 }) : null),
      h('span', { className: 'dsh-agchat-qcard-option-body' },
        h('span', { className: 'dsh-agchat-qcard-option-top' },
          h('span', { className: 'dsh-agchat-qcard-option-label' }, option.title)),
        option.description !== ''
          ? h('span', { className: 'dsh-agchat-qcard-option-desc' }, option.description)
          : null))

      const renderField = (field) => {
        const hint = field.kind === 'single_select'
          ? t('elicitation.selectHint')
          : field.kind === 'multi_select' ? t('elicitation.multiHint') : ''
        return h('div', { key: field.name, className: 'dsh-agchat-qcard-field' },
          h('div', { className: 'dsh-agchat-qcard-field-label' },
            h('span', null, field.title),
            hint === '' ? null : h('span', { className: 'dsh-agchat-qcard-field-hint' }, hint)),
          field.description !== ''
            ? h('div', { className: 'dsh-agchat-qcard-subtitle' }, field.description)
            : null,
          field.kind === 'single_select'
            ? h('div', { className: 'dsh-agchat-qcard-list', role: 'radiogroup', 'aria-label': field.title },
              field.options.map(option => renderOptionCard(
                option,
                values[field.name] === option.value,
                'single',
                () => {
                  if (isSingleQuickCard) {
                    setField(field.name, option.value)
                    respond({ action: 'accept', content: { [field.name]: option.value } })
                  } else {
                    setField(field.name, option.value)
                  }
                },
              )))
            : field.kind === 'multi_select'
              ? h('div', { className: 'dsh-agchat-qcard-list', role: 'group', 'aria-label': field.title },
                field.options.map(option => {
                  const selected = Array.isArray(values[field.name]) && values[field.name].includes(option.value)
                  return renderOptionCard(option, selected, 'multi', () => toggleMulti(field.name, option.value))
                }))
              : field.kind === 'boolean'
                ? h('div', { className: 'dsh-agchat-qcard-bool', role: 'radiogroup', 'aria-label': field.title },
                  [
                    { value: true, title: t('elicitation.yes'), description: '' },
                    { value: false, title: t('elicitation.no'), description: '' },
                  ].map(option => renderOptionCard(
                    { ...option, value: String(option.value) },
                    values[field.name] === option.value,
                    'single',
                    () => setField(field.name, option.value),
                  )))
                : h('input', {
                  type: field.kind === 'number' || field.kind === 'integer' ? 'number' : (field.format === 'email' ? 'email' : 'text'),
                  step: field.kind === 'integer' ? '1' : 'any',
                  className: 'dsh-agchat-qcard-input',
                  value: values[field.name] === undefined || values[field.name] === null ? '' : String(values[field.name]),
                  placeholder: t('elicitation.otherPlaceholder'),
                  'aria-label': field.title,
                  disabled,
                  onChange: (event) => setField(field.name, event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      submitForm()
                    }
                  },
                }))
      }

      return h('div', {
        className: 'dsh-agchat-elicitation',
        role: 'group',
        'aria-label': titleText,
      },
      h('div', { className: 'dsh-agchat-qcard-head' },
        h('div', { className: 'dsh-agchat-qcard-heading' },
          h('div', { className: 'dsh-agchat-qcard-title', role: 'status' }, titleText),
          showMessage ? h('div', { className: 'dsh-agchat-qcard-subtitle' }, elicitation.message) : null,
          elicitation.description ? h('div', { className: 'dsh-agchat-qcard-subtitle' }, elicitation.description) : null)),
      fields.length === 0
        ? null
        : h('div', { className: 'dsh-agchat-qcard-fields' }, fields.map(renderField)),
      localError === null ? null : h('div', { className: 'dsh-agchat-qcard-error', role: 'alert' }, localError),
      h('div', { className: 'dsh-agchat-qcard-actions' },
        !isSingleQuickCard
          ? h('button', {
            type: 'button',
            className: 'dsh-agchat-button',
            'data-variant': 'primary',
            disabled,
            onClick: submitForm,
          }, fields.length === 0 ? t('elicitation.accept') : t('elicitation.submit'))
          : null,
        h('button', {
          type: 'button',
          className: 'dsh-agchat-button',
          disabled,
          onClick: () => respond({ action: 'decline' }),
        }, t('elicitation.decline')),
        h('button', {
          type: 'button',
          className: 'dsh-agchat-button',
          disabled,
          onClick: () => respond({ action: 'cancel' }),
        }, t('elicitation.cancel'))))
    }

    /**
     * Clickable quick-reply cards extracted from a finished assistant question.
     * @param {{options: {prompt: string, items: Array<object>}, t: Function, disabled: boolean, onSend: (text: string) => void, onFill: (text: string) => void, onDismiss: () => void}} props - card props.
     * @returns {object} React element.
     */
    function QuestionOptionsCard({ options, t, disabled, onSend, onFill, onDismiss }) {
      const [custom, setCustom] = useState('')
      const sendCustom = () => {
        const trimmed = custom.trim()
        if (trimmed === '' || disabled) return
        setCustom('')
        onSend(trimmed)
      }
      return h('div', {
        className: 'dsh-agchat-qcard',
        role: 'group',
        'aria-label': t('question.optionsTitle'),
      },
      h('div', { className: 'dsh-agchat-qcard-head' },
        h('div', { className: 'dsh-agchat-qcard-heading' },
          h('div', { className: 'dsh-agchat-qcard-title' }, t('question.optionsTitle')),
          options.prompt !== '' ? h('div', { className: 'dsh-agchat-qcard-subtitle' }, options.prompt) : null),
        h('button', {
          type: 'button',
          className: 'dsh-agchat-qcard-dismiss',
          title: t('question.dismiss'),
          'aria-label': t('question.dismiss'),
          onClick: onDismiss,
        }, '×')),
      h('div', { className: 'dsh-agchat-qcard-list' },
        options.items.map(item => h('div', { key: item.id, className: 'dsh-agchat-qcard-option-row' },
          h('button', {
            type: 'button',
            className: 'dsh-agchat-qcard-option',
            disabled,
            'aria-label': t('question.chooseAria', { label: item.label }),
            onClick: () => onSend(item.replyText),
          },
          h('span', { className: 'dsh-agchat-qcard-indicator', 'aria-hidden': 'true' }),
          h('span', { className: 'dsh-agchat-qcard-option-body' },
            h('span', { className: 'dsh-agchat-qcard-option-top' },
              item.marker !== '' ? h('span', { className: 'dsh-agchat-qcard-marker' }, item.marker) : null,
              h('span', { className: 'dsh-agchat-qcard-option-label' }, item.label),
              item.recommended ? h('span', { className: 'dsh-agchat-qcard-badge' }, t('question.recommended')) : null),
            item.description !== '' ? h('span', { className: 'dsh-agchat-qcard-option-desc' }, item.description) : null)),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-qcard-fill',
            disabled,
            title: t('question.fillInput'),
            'aria-label': `${t('question.fillInput')}: ${item.label}`,
            onClick: () => onFill(item.replyText),
          }, t('question.fillInput'))))),
      h('div', { className: 'dsh-agchat-qcard-other' },
        h('input', {
          type: 'text',
          className: 'dsh-agchat-qcard-input',
          value: custom,
          placeholder: t('question.otherPlaceholder'),
          'aria-label': t('question.otherPlaceholder'),
          disabled,
          onChange: (event) => setCustom(event.target.value),
          onKeyDown: (event) => {
            if (isComposingKey(event)) return
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              sendCustom()
            }
          },
        }),
        h('button', {
          type: 'button',
          className: 'dsh-agchat-button',
          disabled: disabled || custom.trim() === '',
          onClick: sendCustom,
        }, t('question.otherSend'))))
    }

    /**
     * One resource the agent referenced or embedded in a message.
     *
     * The URI is shown as literal code, never as a clickable link: an agent
     * URI is untrusted and may name a local or non-web scheme. The card also
     * never fetches anything; a bounded description and the agent's own
     * modified time are display-only, and embedded text is only a preview.
     * @param {{resource: object, t: Function}} props - resource facts and translator.
     * @returns {object} React element.
     */
    function ResourceCard(props) {
      const { resource, t } = props
      const modified = typeof resource.lastModified === 'string' ? formatSessionTime(resource.lastModified) : null
      const meta = [resource.mimeType, Number.isFinite(resource.size) ? `${resource.size} B` : null,
        modified === null ? null : modified.text,
        Number.isFinite(resource.priority) ? t('resource.priority', { priority: resource.priority }) : null]
        .filter(part => typeof part === 'string' && part !== '')
        .join(' · ')
      return h('div', { className: 'dsh-agchat-resource', 'data-kind': resource.kind },
        h('div', { className: 'dsh-agchat-resource-head' },
          h('span', { className: 'dsh-agchat-resource-kind' },
            t(resource.kind === 'embedded' ? 'resource.embedded' : 'resource.link')),
          h('span', {
            className: 'dsh-agchat-resource-name',
            title: typeof resource.title === 'string' && resource.title !== '' ? resource.title : resource.name,
          }, typeof resource.title === 'string' && resource.title !== '' ? resource.title : resource.name)),
        h('code', { className: 'dsh-agchat-resource-uri' }, resource.uri),
        typeof resource.description === 'string' && resource.description !== ''
          ? h('div', { className: 'dsh-agchat-resource-description', title: resource.description }, resource.description)
          : null,
        meta === '' ? null : h('div', { className: 'dsh-agchat-resource-meta' }, meta),
        typeof resource.preview === 'string' && resource.preview !== ''
          ? h('details', { className: 'dsh-agchat-resource-preview' },
            h('summary', null, t('resource.preview')),
            h('pre', scrollRegionAttributes('', t('resource.preview'), resource.preview, 320, 7), resource.preview),
            resource.truncated === true
              ? h('div', { className: 'dsh-agchat-resource-truncated' }, t('resource.truncated'))
              : null)
          : null)
    }

    const EMPTY_TRANSCRIPT = Object.freeze([])

    /** Index rendered prompts, not tool calls or messages reconstructed on the Host. */
    function transcriptTurns(transcript) {
      const excerpt = (text, limit) => {
        if (typeof text !== 'string') return ''
        const flat = text.trim().slice(0, limit + 1).replace(/\s+/g, ' ')
        return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
      }
      const turns = []
      for (const entry of transcript) {
        if (entry.kind === 'user') {
          const attachments = Array.isArray(entry.attachments) ? entry.attachments.map(item => item.name).filter(Boolean).join(', ') : ''
          turns.push({ id: entry.id, prompt: excerpt(entry.text, 100) || excerpt(attachments, 100), reply: '' })
        } else if (entry.kind === 'agent' && turns.length > 0) {
          const reply = excerpt(entry.text, 170)
          if (reply !== '') turns[turns.length - 1].reply = reply
        }
      }
      return turns
    }

    /** Compact marker rail on wide panels, an expandable list on narrow panels. */
    function TurnNavigation({ turns, active, onJump, panelId, t }) {
      const [expanded, setExpanded] = useState(false)
      const [hovered, setHovered] = useState(null)
      const [focused, setFocused] = useState(null)
      const rootRef = useRef(null)
      const triggerRef = useRef(null)
      const listRef = useRef(null)
      const markerRef = useRef(null)
      const markerActiveRef = useRef(null)

      // Scroll only the rail/list to follow the highlighted turn; scrolling
      // an anchor into view could also move the outer Host panel.
      const showActive = (list, item) => {
        if (list === null || item === null || list.clientHeight === 0) return
        const within = list.getBoundingClientRect()
        const bounds = item.getBoundingClientRect()
        if (bounds.top < within.top) list.scrollTop += bounds.top - within.top
        else if (bounds.bottom > within.bottom) list.scrollTop += bounds.bottom - within.bottom
      }
      useLayoutEffect(() => {
        showActive(markerRef.current, markerActiveRef.current)
        const list = listRef.current
        if (list !== null) showActive(list, list.querySelector('[aria-current="true"]'))
      }, [active, expanded, turns.length])

      useLayoutEffect(() => {
        if (!expanded) return
        const list = listRef.current
        const target = list?.querySelector('[aria-current="true"]') ?? list?.querySelector('button') ?? list
        target?.focus({ preventScroll: true })
      }, [expanded])

      useEffect(() => {
        if (!expanded) return undefined
        const dismiss = event => {
          if (!rootRef.current?.contains(event.target)) setExpanded(false)
        }
        document.addEventListener('pointerdown', dismiss, true)
        return () => document.removeEventListener('pointerdown', dismiss, true)
      }, [expanded])

      const choose = (turn) => {
        setExpanded(false)
        setHovered(null)
        setFocused(null)
        onJump(turn.id)
      }
      const previewId = hovered ?? focused
      const preview = previewId === null ? null : turns.find(turn => turn.id === previewId)
      const previewRef = useRef(null)
      useLayoutEffect(() => {
        const rail = markerRef.current
        const bubble = previewRef.current
        const mark = Array.from(rail?.children ?? []).find(button => button.dataset.turnId === previewId)
        if (!mark || !bubble || rail.clientHeight === 0) return undefined
        const position = () => {
          const pane = rootRef.current.parentElement.getBoundingClientRect()
          const top = rootRef.current.getBoundingClientRect().top
          const rect = mark.getBoundingClientRect()
          const bounds = rail.getBoundingClientRect()
          const center = (rect.top + rect.bottom) / 2
          const half = bubble.offsetHeight / 2
          const clamped = Math.max(pane.top + half + 4, Math.min(center, pane.bottom - half - 4))
          bubble.style.top = `${clamped - top}px`
          bubble.style.visibility = center >= bounds.top && center <= bounds.bottom ? '' : 'hidden'
        }
        position()
        rail.addEventListener('scroll', position, { passive: true })
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(position) : null
        observer?.observe(rootRef.current.parentElement)
        return () => { rail.removeEventListener('scroll', position); observer?.disconnect() }
      }, [previewId, preview?.reply])
      const labelFor = (turn, index) => turn.prompt === ''
        ? t('turnNav.turn', { number: index + 1 })
        : t('turnNav.prompt', { number: index + 1, prompt: turn.prompt })
      return h('nav', {
        ref: rootRef,
        className: 'dsh-agchat-turn-nav',
        'aria-label': t('turnNav.label'),
        onKeyDown: event => {
          if (event.key !== 'Escape' || isComposingKey(event)) return
          if (expanded) {
            setExpanded(false)
            triggerRef.current?.focus({ preventScroll: true })
          } else if (preview) {
            setHovered(null)
            setFocused(null)
          } else return
          event.stopPropagation()
          event.preventDefault()
        },
      },
      h('div', {
        className: 'dsh-agchat-turn-marks',
        ref: markerRef,
        onMouseLeave: () => setHovered(null),
        onKeyDown: event => {
          const items = markerRef.current?.children
          if (!items || isComposingKey(event)) return
          const current = Array.prototype.indexOf.call(items, event.target)
          if (current < 0) return
          let next
          if (event.key === 'ArrowUp') next = Math.max(0, current - 1)
          else if (event.key === 'ArrowDown') next = Math.min(items.length - 1, current + 1)
          else if (event.key === 'Home') next = 0
          else if (event.key === 'End') next = items.length - 1
          else return
          event.preventDefault()
          items[next].focus({ preventScroll: true })
          showActive(markerRef.current, items[next])
        },
      },
        turns.map((turn, index) => h('button', {
          key: turn.id,
          ref: index === active ? markerActiveRef : undefined,
          type: 'button',
          className: 'dsh-agchat-turn-mark',
          tabIndex: turn.id === (focused ?? turns[Math.max(0, active)]?.id) ? 0 : -1,
          'data-turn-id': turn.id,
          'aria-describedby': turn.id === previewId && turn.reply ? `${panelId}-preview` : undefined,
          'aria-label': labelFor(turn, index),
          'aria-current': index === active ? 'true' : undefined,
          onClick: () => choose(turn),
          onMouseEnter: () => setHovered(turn.id),
          onFocus: () => setFocused(turn.id),
          onBlur: () => setFocused(null),
        }))),
      preview ? h('div', { className: 'dsh-agchat-turn-preview', ref: previewRef },
        h('strong', { 'aria-hidden': 'true' }, preview.prompt || t('turnNav.turn', { number: turns.indexOf(preview) + 1 })),
        preview.reply === '' ? null : h('span', { id: `${panelId}-preview`, role: 'tooltip' }, preview.reply)) : null,
      h('button', {
        ref: triggerRef,
        type: 'button',
        className: 'dsh-agchat-turn-trigger',
        title: t('turnNav.label'),
        'aria-label': t('turnNav.label'),
        'aria-expanded': expanded,
        'aria-controls': expanded ? panelId : undefined,
        onClick: () => setExpanded(value => !value),
      }, OutlineIcon(18, [h('path', { d: 'M3 4h10M3 8h7M3 12h10' })])),
      expanded ? h('div', { className: 'dsh-agchat-turn-panel' },
        h('div', { className: 'dsh-agchat-session-head' },
          h('span', { className: 'dsh-agchat-session-title' }, t('turnNav.label')),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-menu-icon',
            'aria-label': t('turnNav.close'),
            onClick: () => { setExpanded(false); triggerRef.current?.focus({ preventScroll: true }) },
          }, h(CloseIcon, { size: 14 }))),
        h('div', { id: panelId, className: 'dsh-agchat-turn-list', ref: listRef, tabIndex: -1 },
          turns.map((turn, index) => h('button', {
            key: turn.id,
            type: 'button',
            className: 'dsh-agchat-session-item',
            'aria-current': index === active ? 'true' : undefined,
            'data-active': index === active ? 'true' : undefined,
            onClick: () => choose(turn),
          }, h('span', { className: 'dsh-agchat-session-item-title' }, labelFor(turn, index)))))) : null)
    }

    /**
     * One live ACP notice.
     *
     * The title and description are agent-provided display text, not
     * localization keys, and they never reach stored history. Severity only
     * chooses a color token; an unknown severity falls back to the neutral one.
     * @param {{entry: object, t: Function}} props - notice row and translator.
     * @returns {object} React element.
     */
    function AcpNotice(props) {
      const { entry, t } = props
      const severity = entry.severity === 'warning' || entry.severity === 'error' ? entry.severity : 'info'
      return h('div', {
        className: 'dsh-agchat-acp-notice',
        'data-severity': severity,
        role: severity === 'error' ? 'alert' : 'status',
        'aria-label': t('acpNotice.title'),
      },
      h('div', { className: 'dsh-agchat-acp-notice-title' }, linkifyText(entry.title)),
      typeof entry.description === 'string' && entry.description !== ''
        ? h('div', { className: 'dsh-agchat-acp-notice-body' }, linkifyText(entry.description))
        : null)
    }

    /**
     * One bounded context-compaction row.
     *
     * The row is keyed by the agent's own `compactionId` upstream, so every
     * later update patches this same display position. Only bounded summary
     * content is rendered; a failed or disconnected compaction keeps its error
     * or the client-side terminal reason visible.
     * @param {{entry: object, t: Function, markdown: Function | null | undefined}} props - compaction row and translator.
     * @returns {object} React element.
     */
    function CompactionRow(props) {
      const { entry, t, markdown } = props
      const status = typeof entry.status === 'string' && entry.status !== '' ? entry.status : 'in_progress'
      const known = status === 'in_progress' || status === 'completed' || status === 'failed' || status === 'cancelled'
      const statusLabel = known ? t(`compaction.status.${status}`) : status
      const summary = Array.isArray(entry.summary) ? entry.summary : []
      const text = summary
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('\n')
      const images = summary.filter(block => block?.type === 'image' && typeof block.data === 'string')
      const resources = summary.filter(block => block?.type === 'resource_link' || block?.type === 'resource')
      const omitted = summary.filter(block => (block?.type === 'image' && typeof block.data !== 'string')
        || block?.type === 'audio').length
      const closed = entry.closedBy === 'disconnected' || entry.closedBy === 'agent-exited'
        ? t(`compaction.closed.${entry.closedBy}`)
        : null
      const hasError = typeof entry.error === 'string' && entry.error !== ''
      const body = text !== '' || images.length > 0 || resources.length > 0 || omitted > 0 || hasError
        ? h('div', { className: 'dsh-agchat-compaction-body' },
          hasError ? h('div', { className: 'dsh-agchat-compaction-error', role: 'alert' }, linkifyText(entry.error)) : null,
          text === '' ? null : h(AssistantText, { text, markdown, t, streaming: false }),
          images.length === 0 ? null : h('div', { className: 'dsh-agchat-compaction-images' },
            images.map((image, index) => h('img', {
              key: `${image.mimeType}-${index}`,
              src: `data:${image.mimeType};base64,${image.data}`,
              alt: '',
            }))),
          resources.length === 0 ? null : h('div', { className: 'dsh-agchat-resources' },
            resources.map((resource, index) => h(ResourceCard, { key: `${resource.uri}-${index}`, resource, t }))),
          omitted === 0 ? null : h('div', { className: 'dsh-agchat-compaction-note' }, t('compaction.mediaOmitted')),
          entry.truncated === true
            ? h('div', { className: 'dsh-agchat-compaction-truncated' }, t('compaction.truncated'))
            : null)
        : null
      return h('div', { className: 'dsh-agchat-compaction', 'data-status': status },
        h('div', { className: 'dsh-agchat-compaction-head' },
          h('span', { className: 'dsh-agchat-compaction-badge' }, t('compaction.title')),
          h('span', { className: 'dsh-agchat-compaction-status', role: 'status' }, statusLabel)),
        closed === null ? null : h('div', { className: 'dsh-agchat-compaction-note' }, closed),
        body)
    }

    // #region turn-activity-format
    function formatToolDuration(tool, running = false) {
      const ms = Number.isFinite(tool.startedAt) && Number.isFinite(tool.updatedAt)
        ? tool.updatedAt - tool.startedAt : tool.elapsedMs
      return running || !Number.isFinite(ms) || ms < 0 ? null : ms < 1000 ? `${ms} ms` : formatDurationMs(ms)
    }

    function runningStatus(entry, tools, waiting, approvalTool, t) {
      if (waiting) {
        const title = approvalTool?.title || approvalTool?.toolCallId
        return title ? t('activity.waiting', { title }) : t('activity.waitingResponse')
      }
      const current = tools.findLast(tool => typeof tool.status === 'string'
        && TOOL_STATUS_LABELS.get(tool.status.trim().toLowerCase()) === 'in_progress')
      if (current) return t('activity.running', { title: current.title || current.toolCallId })
      return t(entry.thought && !entry.text ? 'thinking.streaming' : 'status.working')
    }
    // #endregion turn-activity-format

    function TranscriptEntry(props) {
      const {
        entry, anchorId, t, markdown, waiting, approvalTool, elapsed, onPreviewImage, onOpenRuntime, onRevealActivity,
        questionOptions, questionDisabled, onAnswerQuestion, onFillQuestion, onDismissQuestion, suppressError, suspendedNotice,
      } = props
      const [open, setOpen] = useState(false)
      const [activityJump, setActivityJump] = useState(null)
      function jumpToActivity(kind, target) {
        setOpen(true)
        setActivityJump({ kind, target })
      }
      if (entry.kind === 'acp-notice') return h(AcpNotice, { entry, t })
      if (entry.kind === 'compaction') return h(CompactionRow, { entry, t, markdown })
      if (entry.kind === 'notice') {
        const noticeKey = suspendedNotice === true && entry.text === 'disconnected' ? 'idleSuspended' : entry.text
        return h('div', {
          className: 'dsh-agchat-notice',
          'data-level': entry.level === 'error' ? 'error' : undefined,
          role: entry.level === 'error' ? 'alert' : undefined,
        }, noticeText(t, noticeKey))
      }
      const entryTime = formatEntryTime(entry.at)
      if (entry.kind === 'user') {
        const attachments = Array.isArray(entry.attachments) ? entry.attachments : []
        return h('div', { className: 'dsh-agchat-row', 'data-kind': 'user', id: anchorId, tabIndex: -1 },
          h('div', { className: 'dsh-agchat-user-stack' },
            attachments.length === 0
              ? null
              : h('div', { className: 'dsh-agchat-attachments' },
                attachments.map((attachment, index) => h(AttachmentChip, {
                  key: `${attachment.name}-${index}`,
                  label: `${attachment.type === 'image' ? '🖼 ' : '📄 '}${attachment.name}`,
                }))),
            entry.text === ''
              ? null
              : h('div', { className: 'dsh-agchat-bubble' }, entry.text),
            entry.text === ''
              ? null
              : h('div', { className: 'dsh-agchat-copy-row' },
                entryTime === null
                  ? null
                  : h('time', { className: 'dsh-agchat-entry-time', dateTime: entryTime.iso }, entryTime.text),
                h(CopyButton, { text: entry.text, t }))))
      }
      const tools = Array.isArray(entry.tools) ? entry.tools : []
      const plans = Array.isArray(entry.plans) ? entry.plans : []
      const approvals = Array.isArray(entry.approvals) ? entry.approvals : []
      const resources = Array.isArray(entry.resources) ? entry.resources : []
      const images = Array.isArray(entry.images) ? entry.images : []
      const approvalReceipts = approvals.length === 0 ? null : entry.approvals.map(receipt => h('div', {
        key: receipt.id, className: 'dsh-agchat-receipt',
      }, t('permission.receipt', {
        title: receipt.toolCall.title || receipt.toolCall.toolCallId,
        choice: receipt.option?.name ?? t(['user-declined', 'turn-ended', 'turn-failed', 'agent-exited', 'disconnected', 'superseded'].includes(receipt.reason)
          ? `permission.receipt.${receipt.reason}` : 'permission.receipt.cancelled'),
      })))
      const hasActivity = entry.streaming === true || tools.length > 0 || plans.length > 0
        || approvals.length > 0 || Boolean(entry.thought) || Number.isFinite(entry.durationMs)
      const status = entry.streaming === true ? runningStatus(entry, tools, waiting, approvalTool, t) : ''
      const stopLabel = entry.streaming !== true ? ACP_STOP_LABELS.get(entry.stopReason) : undefined
      const stopNote = stopLabel === undefined ? null : t(stopLabel)
      const renderAnswerImage = (image, index) => {
        const label = t('attach.answerImage', { index: index + 1 })
        const source = `data:${image.mimeType};base64,${image.data}`
        const key = `${image.mimeType}-${index}`
        const img = h('img', { src: source, alt: '' })
        return typeof onPreviewImage === 'function'
          ? h('button', {
            key,
            type: 'button',
            className: 'dsh-agchat-image',
            title: label,
            'aria-label': label,
            onClick: () => onPreviewImage(image, index),
          }, img)
          : h('span', { key, className: 'dsh-agchat-image' }, img)
      }
      const presentation = Array.isArray(entry.presentation) ? entry.presentation : []
      const firstText = presentation.findIndex(item => item.kind === 'text')
      const lastText = presentation.findLastIndex(item => item.kind === 'text')
      const ordered = firstText !== -1 && (presentation.length > 1)
      const toolById = ordered ? new Map(tools.map(tool => [tool.toolCallId, tool])) : null
      const resourceByIndex = ordered ? new Map(resources.map(resource => [resource.presentationIndex, resource])) : null
      return h('div', { className: 'dsh-agchat-row', 'data-kind': 'agent' },
        hasActivity ? h(ToolCallList, {
          tools, plans, thought: entry.thought, streaming: entry.streaming, status, waiting,
          elapsed: entry.streaming ? elapsed : entry.durationMs, stopReason: entry.stopReason,
          approvalReceipts, t, onOpenRuntime, open, setOpen, activityJump, onActivityJump: jumpToActivity, onRevealActivity,
        }) : null,
        Array.isArray(entry.elicitations) ? entry.elicitations.map(receipt => {
          const reasonKey = t(['user-declined', 'user-cancelled', 'turn-cancelled', 'turn-ended', 'turn-failed', 'agent-exited', 'disconnected', 'superseded'].includes(receipt.reason)
            ? `elicitation.receipt.${receipt.reason}` : 'elicitation.receipt.user-cancelled')
          if (receipt.mode === 'url') {
            // "Opened" is the explicit consent action; "Completed" can only come
            // from a matching `elicitation/complete` notification, so the two
            // states stay distinguishable in the transcript.
            const choice = receipt.completed === true
              ? t('elicitation.url.completed')
              : receipt.action === 'accept' ? t('elicitation.url.opened') : reasonKey
            return h('div', { key: receipt.id, className: 'dsh-agchat-receipt' },
              t('elicitation.url.receipt', { host: receipt.host ?? '', choice }))
          }
          return h('div', { key: receipt.id, className: 'dsh-agchat-receipt' }, t('elicitation.receipt', {
            title: receipt.message || t('elicitation.title'),
            choice: receipt.summary ?? reasonKey,
          }))
        }) : null,
        ordered ? presentation.map((item, index) => {
          if (item.kind === 'text') return h(AssistantText, {
            key: index, text: entry.text.slice(item.start, item.end), streaming: entry.streaming && index === lastText, markdown, t,
          })
          if (item.kind === 'resource' && resourceByIndex.has(item.index)) return h('div', { key: index, className: 'dsh-agchat-resources' },
            h(ResourceCard, { resource: resourceByIndex.get(item.index), t }))
          if (item.kind === 'image' && images[item.index] !== undefined) return h('div', { key: index, className: 'dsh-agchat-images' },
            renderAnswerImage(images[item.index], item.index))
          if (item.kind === 'tool' && index > firstText && index < lastText && toolById.has(item.id)) {
            const tool = toolById.get(item.id)
            const title = tool.title || item.id
            const status = typeof tool.status === 'string' ? tool.status.trim() : ''
            const statusLabel = TOOL_STATUS_LABELS.get(status.toLowerCase())
            const tone = toolStatusTone(status)
            const duration = formatToolDuration(tool, entry.streaming && tone === 'running')
            return h('button', {
              key: index, type: 'button', className: 'dsh-agchat-activity-jump', 'data-tone': tone,
              title: t('activity.openTool', { title }),
              onClick: () => jumpToActivity('tool', item.id),
            },
            h('span', { 'aria-hidden': 'true' }, TOOL_KIND_MARKS.get(tool.kind) ?? TOOL_KIND_MARKS.get('other')),
            statusLabel ? h('span', { className: 'dsh-agchat-activity-jump-status', 'aria-hidden': 'true' }, TOOL_STATUS_MARKS[statusLabel]) : null,
            h('span', { className: 'dsh-agchat-activity-jump-label' }, title),
            h('span', { className: 'dsh-agchat-sr' }, statusLabel ? t(`tools.status.${statusLabel}`) : status),
            duration === null ? null : h('span', { className: 'dsh-agchat-tool-time' }, duration))
          }
          return null
        }) : entry.text === ''
          ? null
          : h(AssistantText, { text: entry.text, streaming: entry.streaming, markdown, t }),
        entry.text === ''
          ? null
          : h('div', { className: 'dsh-agchat-copy-row' },
            entryTime === null
              ? null
              : h('time', { className: 'dsh-agchat-entry-time', dateTime: entryTime.iso }, entryTime.text),
            h(CopyButton, { text: entry.text, t })),
        ordered || resources.length === 0
          ? null
          : h('div', { className: 'dsh-agchat-resources' },
            resources.map((resource, index) => h(ResourceCard, {
              key: `${resource.uri}-${index}`,
              resource,
              t,
            }))),
        ordered || images.length === 0
          ? null
          : h('div', { className: 'dsh-agchat-images' },
            images.map(renderAnswerImage)),
         stopNote === null ? null : h('div', { className: 'dsh-agchat-stop-reason' }, stopNote),
        questionOptions !== null && questionOptions !== undefined
          ? h(QuestionOptionsCard, {
            options: questionOptions,
            t,
            disabled: questionDisabled === true,
            onSend: onAnswerQuestion,
            onFill: onFillQuestion,
            onDismiss: onDismissQuestion,
          })
          : null,
        suppressError || entry.error === null || entry.error === undefined
          ? null
          : h('div', { className: 'dsh-agchat-notice', 'data-level': 'error' }, linkifyText(errorText(t, { code: entry.error, message: entry.error }))))
    }

    /**
     * The sidebar panel page: one ACP chat, no session binding.
     * @param {object} props - slot props: `t` from the locale seat and `onClose` from inject.
     * @returns {object} React element.
     */
    function ChatPage(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackTranslate
      const onClose = typeof props.onClose === 'function' ? props.onClose : null
      const openPluginSettings = typeof props.openPluginSettings === 'function' ? props.openPluginSettings : null
      const canOpenPluginSettings = typeof props.canOpenPluginSettings === 'function' ? props.canOpenPluginSettings : null
      const inRightSidebar = props.inRightSidebar === true
      const visible = props.visible !== false
      // Both locations (and split right panes) can be mounted at the same time.
      const viewId = useId()
      const MENU_ID = `${viewId}-command-menu`
      const MENU_LIST_ID = `${viewId}-command-list`
      const MENU_ROW_ID_PREFIX = `${viewId}-command-row-`
      const MODEL_REASON_ID = `${viewId}-model-reason`
      const EFFORT_REASON_ID = `${viewId}-effort-reason`
      const DIAG_ID = `${viewId}-diagnostics`
      const DIAG_TITLE_ID = `${viewId}-diagnostics-title`
      const SESSION_MENU_ID = `${viewId}-session-menu`
      const SESSION_MENU_TITLE_ID = `${viewId}-session-menu-title`
      const SESSION_PROJECT_ID = `${viewId}-session-project`
      const SESSION_PROJECT_TITLE_ID = `${viewId}-session-project-title`
      const MORE_MENU_ID = `${viewId}-more-menu`
      const LOCAL_HISTORY_ID = `${viewId}-local-history`
      const LOCAL_HISTORY_TITLE_ID = `${viewId}-local-history-title`
      const LOCAL_HISTORY_NOTE_ID = `${viewId}-local-history-note`
      /** Debounce before one saved-history search request. */
      const LOCAL_HISTORY_SEARCH_MS = 250
      const readingId = `${viewId}-reading`
      const draftWaitingId = `${viewId}-draft-waiting`
      const turnAnchorId = id => `${viewId}-turn-${id}`
      const [snapshot, setSnapshot] = useState(null)
      const [failure, setFailure] = useState(null)
      const [pollError, setPollError] = useState(null)
      const [syncPaused, setSyncPaused] = useState(false)
      const [syncNonce, setSyncNonce] = useState(0)
      const [draftState, setDraftState] = useState(() => draftStore.getSnapshot())
      const { text, attachments, queued } = draftState
      const setText = draftStore.setText
      const setAttachments = draftStore.setAttachments
      const setQueued = draftStore.setQueued
      const [dragging, setDragging] = useState(false)
      const [readingFiles, setReadingFiles] = useState(0)
      const [queueEdit, setQueueEdit] = useState(null)
      const queueEditId = queueEdit === null ? null : queueEdit.id
      const [pending, setPending] = useState(false)
      const [directoryChoice, setDirectoryChoice] = useState(null)
      const [additionalChoices, setAdditionalChoices] = useState(() => new Map())
      const [configEdits, setConfigEdits] = useState({})
      const [menu, setMenu] = useState(null)
      const [statOpen, setStatOpen] = useState(null)
      const [localHistory, setLocalHistory] = useState(null)
      const [localHistoryQuery, setLocalHistoryQuery] = useState('')
      const [historyViewBusy, setHistoryViewBusy] = useState(false)
      const [diagExpanded, setDiagOpen] = useState(false)
      const diagOpen = visible && diagExpanded
      const [sessionMenuExpanded, setSessionMenuExpanded] = useState(false)
      const [moreExpanded, setMoreExpanded] = useState(false)
      const moreOpen = visible && moreExpanded
      const [sessionMenu, setSessionMenu] = useState(null)
      // Both entry points share the same workspace and conversation list.
      const [sessionMenuAnchor, setSessionMenuAnchor] = useState('header')
      const [diagView, setDiagView] = useState(null)
      const [diagNonce, setDiagNonce] = useState(0)
      const [cliUpdateOverride, setCliUpdateOverride] = useState(null)
      const [cliUpdatePending, setCliUpdatePending] = useState(null)
      const [cliUpdateLocalError, setCliUpdateLocalError] = useState(null)
      const [handoffConfirm, setHandoffConfirm] = useState(false)
      const [handoffInfo, setHandoffInfo] = useState(null)
      const [forkConfirm, setForkConfirm] = useState(false)
      const [usageView, setUsageView] = useState(() => readPersistedUsage(sessionStore))
      const [usageBusy, setUsageBusy] = useState(false)
      const [usageNonce, setUsageNonce] = useState(0)
      const [resumeBusy, setResumeBusy] = useState(false)
      const [resumeConfirm, setResumeConfirm] = useState(false)
      const [resumed, setResumed] = useState(null)
      const [markdown, setMarkdown] = useState(() => markdownRenderer)
      const [showScrollBottom, setShowScrollBottom] = useState(false)
      const [activeTurn, setActiveTurn] = useState(-1)
      const turnFrameRef = useRef(null)
      const [workingElapsedMs, setWorkingElapsedMs] = useState(null)
      const [previewImage, setPreviewImage] = useState(null)
      const [dismissedQuestions, setDismissedQuestions] = useState({})
      const scrollRef = useRef(null)
      const pageRef = useRef(null)
      const stickRef = useRef(true)
      const fileRef = useRef(null)
      const revokedRef = useRef(false)
      const textareaRef = useRef(null)
      const plusRef = useRef(null)
      const modelRef = useRef(null)
      const effortRef = useRef(null)
      const modeRef = useRef(null)
      const diagRef = useRef(null)
      const diagTriggerRef = useRef(null)
      const statDockRef = useRef(null)
      const statTriggerRefs = useRef({ activity: null, usage: null, context: null })
      const sessionTriggerRef = useRef(null)
      const composerTriggerRef = useRef(null)
      const sessionMenuRef = useRef(null)
      const moreRef = useRef(null)
      const moreTriggerRef = useRef(null)
      const sessionMenuTokenRef = useRef(0)
      const sessionProjectHeadingRef = useRef(null)
      const sessionFolderPathRef = useRef(null)
      const sessionHistoryRowRef = useRef(null)
      const diagSampleRef = useRef(null)
      const diagBusyRef = useRef(false)
      const handoffActionRef = useRef(null)
      const handoffConfirmRef = useRef(null)
      const handoffPanelRef = useRef(null)
      const forkConfirmRef = useRef(null)
      const usageRefreshRef = useRef(false)
      const searchRef = useRef(null)
      const menuRef = useRef(null)
      const menuBodyRef = useRef(null)
      const returnCaretRef = useRef(null)
      const caretRef = useRef(null)
      const lastCaretRef = useRef(null)
      const localHistoryTokenRef = useRef(0)
      const localHistorySearchTimerRef = useRef(null)
      const localHistoryRef = useRef(null)
      const localHistorySearchRef = useRef(null)
      const localHistoryCancelRef = useRef(null)
      const localHistoryDeleteTriggerRef = useRef(null)
      const localHistoryTriggerRef = useRef(null)
      const localOpenInFlightRef = useRef(false)
      const historyPreviewScrollRef = useRef(null)
      const historyPreviewStickRef = useRef(true)
      const renderedHistoryIdRef = useRef(null)
      const viewingCloseRef = useRef(null)
      const viewingContinueRef = useRef(null)
      const resumeConfirmRef = useRef(null)
      const restoreContinueFocusRef = useRef(false)
      const wasViewingRef = useRef(false)
      const historyReturnScrollRef = useRef(null)
      const historyOpenedFromProjectRef = useRef(false)
      const historyRestoreScrollRef = useRef(null)
      const resumeInFlightRef = useRef(false)
      const stateEpochRef = useRef(0)
      const pollRequestRef = useRef(null)
      const lastActivityAtRef = useRef(Date.now())
      const advanceStateEpoch = () => {
        stateEpochRef.current += 1
        pollRequestRef.current?.abort()
      }
      const noteSyncActivity = () => {
        lastActivityAtRef.current = Date.now()
      }
      const wakeSync = () => {
        lastActivityAtRef.current = Date.now()
        setSyncPaused(current => (current ? false : current))
      }
      const resumeSync = () => {
        lastActivityAtRef.current = Date.now()
        setPollError(null)
        setSyncPaused(false)
        setSyncNonce(value => value + 1)
      }
      const focusComposerRef = useRef(false)
      const composerRef = useRef(null)
      const cardRef = useRef(null)
      const draftAttachmentsRef = useRef(null)
      const previousDraftAttachmentsRef = useRef(attachments)
      const queueAutoRef = useRef(null)
      const queueEditRef = useRef(null)
      // One submission attempt per composer action. The key survives an
      // ambiguous transport failure so a manual retry cannot prompt twice.
      const promptAttemptRef = useRef(null)
      const questionAttemptRef = useRef(null)
      const queueEditTriggerRef = useRef(null)
      const queueEditWasOpenRef = useRef(false)
      const configFlushRef = useRef(false)
      const dragDepthRef = useRef(0)
      const readingRef = useRef(0)
      const previewCloseRef = useRef(null)
      const previewTriggerRef = useRef(null)
      const stateIdentityRef = useRef({ sessionId: null, directory: null })
      const repinFrameRef = useRef(0)
      const lastRegionHeightRef = useRef(-1)
      const phaseRef = useRef('idle')

      /**
       * Pin the transcript to its live edge once, after layout, and only when
       * the user was already sticky. High-frequency keyboard/panel events are
       * deduplicated into one frame so an in-progress scroll is not fought.
       * @returns {void}
       */
      const scheduleRepin = () => {
        if (!stickRef.current) return
        if (repinFrameRef.current !== 0) return
        if (typeof requestAnimationFrame !== 'function') return
        repinFrameRef.current = requestAnimationFrame(() => {
          repinFrameRef.current = 0
          if (!stickRef.current) return
          const region = scrollRef.current
          if (region === null || region.clientHeight === 0) return
          region.scrollTop = region.scrollHeight
          setShowScrollBottom(false)
        })
      }

      const scrollToBottom = () => {
        stickRef.current = true
        setShowScrollBottom(false)
        const region = scrollRef.current
        if (region !== null) region.scrollTop = region.scrollHeight
      }

      /**
       * Re-pin only when the transcript's own height changed, not on every
       * visual-viewport scroll event. Content growth is handled by `rev`.
       * @returns {void}
       */
      const repinOnRegionResize = () => {
        const region = scrollRef.current
        if (region === null) return
        if (region.clientHeight === lastRegionHeightRef.current) return
        lastRegionHeightRef.current = region.clientHeight
        scheduleRepin()
      }

      useEffect(() => {
        let active = true
        const update = () => {
          // A bare function argument would be treated as a state updater.
          if (active) setMarkdown(() => markdownRenderer)
        }
        update()
        const unsubscribe = subscribeMarkdown(update)
        void ensureMarkdownRenderer()
        return () => {
          active = false
          unsubscribe()
        }
      }, [])

      // Mobile browsers shrink the visual viewport for the soft keyboard
      // without changing the layout viewport, and the Host frame is exactly
      // 100% tall, so no CSS length can reserve that space on its own. Publish
      // the full still-obscured bottom strip as one custom property: the
      // composer adds it through max() next to its base padding and the
      // safe-area inset, so the same strip is never counted twice. The value
      // is zero on desktop, when pinch-zoomed, and for small toolbar changes.
      // The same measurement publishes the fixed sheet bounds for the tiny
      // command-menu fallback and toggles the compact-composer attribute.
      useLayoutEffect(() => {
        const root = pageRef.current
        if (root === null) return undefined
        const viewport = typeof window === 'undefined' ? undefined : window.visualViewport
        if (viewport === undefined || viewport === null) return undefined
        const sync = () => {
          const layoutHeight = typeof window.innerHeight === 'number' ? window.innerHeight : 0
          const obscured = keyboardInsetFor(layoutHeight, viewport)
          const keyboard = inRightSidebar && obscured > 0
            ? Math.max(0, Math.round(root.getBoundingClientRect().bottom - (layoutHeight - obscured)))
            : obscured
          const offsetTop = typeof viewport.offsetTop === 'number' ? viewport.offsetTop : 0
          const height = typeof viewport.height === 'number' ? viewport.height : layoutHeight
          root.style.setProperty('--dsh-agchat-keyboard-inset', `${keyboard}px`)
          root.style.setProperty('--dsh-agchat-sheet-top', `${Math.max(0, Math.round(offsetTop))}px`)
          root.style.setProperty('--dsh-agchat-sheet-height', `${Math.max(0, Math.round(height))}px`)
          if (keyboard > 0) root.setAttribute('data-keyboard-open', 'true')
          else root.removeAttribute('data-keyboard-open')
          repinOnRegionResize()
        }
        viewport.addEventListener('resize', sync)
        viewport.addEventListener('scroll', sync)
        sync()
        return () => {
          viewport.removeEventListener('resize', sync)
          viewport.removeEventListener('scroll', sync)
          root.style.removeProperty('--dsh-agchat-keyboard-inset')
          root.style.removeProperty('--dsh-agchat-sheet-top')
          root.style.removeProperty('--dsh-agchat-sheet-height')
          root.removeAttribute('data-keyboard-open')
        }
      }, [])

      // Measure the real room between the page top and the composer top while
      // the menu is open. The value is published on the menu element itself so
      // a keyboard or composer resize can shrink/grow it without a re-render.
      // Below 160px the anchored popover cannot show its pinned head/filter
      // plus one row, so it becomes a fixed sheet sized to the visual viewport;
      // in both layouts only the list scrolls.
      useLayoutEffect(() => {
        if (menu === null) return undefined
        const menuElement = menuRef.current
        const pageElement = pageRef.current
        const composer = composerRef.current
        const card = cardRef.current
        if (menuElement === null || pageElement === null || composer === null || card === null) return undefined
        const measure = () => {
          if (menuRef.current !== menuElement) return
          const bounds = pageElement.getBoundingClientRect()
          // The popover is anchored to the card, so its room is measured to the
          // card top; the outer composer is still observed because banners and
          // attachments above the card can move that top.
          const room = menuRoomFor(bounds.top, card.getBoundingClientRect().top)
          if (inRightSidebar) {
            const cardTop = card.getBoundingClientRect().top + card.clientTop
            menuElement.style.setProperty('--dsh-agchat-pane-menu-top', `${bounds.top - cardTop + 4}px`)
          }
          const viewportWidth = document.documentElement.clientWidth || window.innerWidth
          menuElement.style.setProperty('--dsh-agchat-sheet-left', `${Math.max(0, bounds.left)}px`)
          menuElement.style.setProperty('--dsh-agchat-sheet-right', `${Math.max(0, viewportWidth - bounds.right)}px`)
          menuElement.style.setProperty('--dsh-agchat-menu-room', `${room}px`)
          if (menuSheetFor(room)) menuElement.setAttribute('data-sheet', 'true')
          else menuElement.removeAttribute('data-sheet')
        }
        measure()
        let observer = null
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(measure)
          observer.observe(pageElement)
          observer.observe(composer)
          observer.observe(card)
        }
        window.addEventListener('resize', measure)
        const viewport = window.visualViewport
        if (viewport !== undefined && viewport !== null) {
          viewport.addEventListener('resize', measure)
          viewport.addEventListener('scroll', measure)
        }
        return () => {
          if (observer !== null) observer.disconnect()
          window.removeEventListener('resize', measure)
          if (viewport !== undefined && viewport !== null) {
            viewport.removeEventListener('resize', measure)
            viewport.removeEventListener('scroll', measure)
          }
          menuElement.style.removeProperty('--dsh-agchat-pane-menu-top')
          menuElement.style.removeProperty('--dsh-agchat-menu-room')
          menuElement.style.removeProperty('--dsh-agchat-sheet-left')
          menuElement.style.removeProperty('--dsh-agchat-sheet-right')
          menuElement.removeAttribute('data-sheet')
        }
      }, [menu === null])

      useEffect(() => {
        revokedRef.current = false
        return () => { revokedRef.current = true }
      }, [])

      useEffect(() => {
        setDraftState(draftStore.getSnapshot())
        return draftStore.subscribe(() => {
          setDraftState(draftStore.getSnapshot())
        })
      }, [])

      useEffect(() => {
        if (!visible || syncPaused) return undefined
        let stopped = false
        let timer = null
        let deadline = null
        let request = null
        let cursor = null
        const tick = async () => {
          // Do not apply a response from before a successful explicit action.
          const epoch = stateEpochRef.current
          const currentRequest = new AbortController()
          request = currentRequest
          pollRequestRef.current = currentRequest
          deadline = setTimeout(() => currentRequest.abort(), POLL_TIMEOUT_MS)
          const result = await readState(cursor, currentRequest.signal)
          clearTimeout(deadline)
          if (pollRequestRef.current === currentRequest) pollRequestRef.current = null
          if (stopped) return
          request = null
          if (epoch === stateEpochRef.current) {
            if (result.ok === true) {
              cursor = result.cursor ?? null
              setPollError(null)
              setSnapshot(result.value)
            } else {
              cursor = null
              setPollError(result.error)
            }
          } else {
            // An action may have replaced the view without a Host revision
            // in this response. Re-read immediately instead of waiting on it.
            cursor = null
          }
          const delay = epoch !== stateEpochRef.current ? 0
            : (result.ok === true && result.cursor !== undefined ? POLL_UPDATE_MS : POLL_RETRY_MS)
          timer = setTimeout(tick, delay)
        }
        void tick()
        return () => {
          stopped = true
          clearTimeout(timer)
          clearTimeout(deadline)
          request?.abort()
        }
      }, [visible, syncPaused, syncNonce])

      const rev = snapshot === null ? 0 : snapshot.rev
      useEffect(() => {
        if (snapshot !== null) noteSyncActivity()
        if (stickRef.current) scheduleRepin()
      }, [rev])

      // The keyboard inset and the composer both change the transcript's
      // height outside React. Re-pin once per real height change, and only
      // while the user was already at the live edge.
      useLayoutEffect(() => {
        const region = scrollRef.current
        if (region === null) return undefined
        lastRegionHeightRef.current = region.clientHeight
        if (typeof ResizeObserver !== 'function') return undefined
        const observer = new ResizeObserver(repinOnRegionResize)
        observer.observe(region)
        return () => {
          observer.disconnect()
          if (repinFrameRef.current !== 0) {
            cancelAnimationFrame(repinFrameRef.current)
            repinFrameRef.current = 0
          }
        }
      }, [])

      /**
       * Open the shared image lightbox and remember what had focus, so closing
       * returns the user to the thumbnail they used instead of dropping focus.
       * @param {{name: string, src: string}} next - image to show.
       * @param {HTMLElement} [trigger] - the thumbnail that opened the preview.
       * @returns {void}
       */
      const openPreviewImage = (next, trigger) => {
        if (typeof document !== 'undefined') {
          const active = trigger ?? document.activeElement
          previewTriggerRef.current = active !== null && active !== document.body
            && typeof active.focus === 'function' ? active : null
        }
        setPreviewImage(next)
      }

      /** Close the image lightbox. @returns {void} */
      const closePreviewImage = () => setPreviewImage(null)

      /**
       * Keep Tab inside the modal lightbox; Escape is handled document-wide.
       * @param {object} event - React keyboard event.
       * @returns {void}
       */
      const onPreviewKeyDown = (event) => {
        if (event.key !== 'Tab') return
        const card = event.currentTarget.querySelector('.dsh-agchat-lightbox-card')
        if (card === null) return
        const items = Array.from(card.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'))
        if (items.length === 0) {
          event.preventDefault()
          return
        }
        const first = items[0]
        const last = items[items.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }

      // Escape closes the attachment image preview lightbox.
      useEffect(() => {
        if (previewImage === null) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Tab') {
            // Clicking the title or image can move focus to the body, which
            // bypasses the dialog's own keydown; keep Tab on the close control.
            const close = previewCloseRef.current
            if (close !== null && (!inRightSidebar || pageRef.current?.contains(event.target))) {
              event.preventDefault()
              close.focus()
            }
            return
          }
          if (event.key !== 'Escape' || (inRightSidebar && !pageRef.current?.contains(event.target))) return
          event.preventDefault()
          closePreviewImage()
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [previewImage !== null])

      // Focus the close control when the lightbox opens, and restore the
      // thumbnail that opened it when it closes.
      useLayoutEffect(() => {
        if (previewImage === null) return
        const close = previewCloseRef.current
        if (close !== null && typeof close.focus === 'function') close.focus()
      }, [previewImage === null])
      useLayoutEffect(() => {
        if (previewImage !== null) return
        const trigger = previewTriggerRef.current
        previewTriggerRef.current = null
        if (trigger !== null && typeof trigger.focus === 'function'
          && typeof document !== 'undefined' && document.contains(trigger)) {
          trigger.focus()
        }
      }, [previewImage === null])

      // Reveal newly added files without moving the page or jumping on removal.
      useLayoutEffect(() => {
        const previous = previousDraftAttachmentsRef.current
        previousDraftAttachmentsRef.current = attachments
        const tray = draftAttachmentsRef.current
        if (tray !== null && attachments.some(item => !previous.some(old => old.key === item.key))) {
          tray.scrollTop = tray.scrollHeight
        }
      }, [attachments])

      // A command insert and a menu close both return the caret to the
      // composer; apply it once the new draft is in the textarea.
      useLayoutEffect(() => {
        const caret = caretRef.current
        if (caret === null) return
        caretRef.current = null
        const area = textareaRef.current
        if (area === null || area.disabled) return
        area.focus()
        try {
          area.setSelectionRange(caret, caret)
        } catch {
          // A caret is advisory; the inserted text still stands.
        }
      }, [text])

      /**
       * Run one action with the shared pending and failure handling.
       * @param {() => Promise<{ok: boolean, value?: object, error?: object}>} action - action to run.
       * @param {() => void} [onSuccess] - success side effect.
       * @returns {Promise<void>} resolution after the action.
       */
      const run = async (action, onSuccess) => {
        wakeSync()
        setPending(true)
        setFailure(null)
        try {
          const result = await action()
          if (revokedRef.current) return
          if (result.ok === true) {
            if (typeof result.value === 'object' && result.value !== null) {
              advanceStateEpoch()
              setSnapshot(result.value)
            }
            if (onSuccess !== undefined) onSuccess()
          } else {
            setFailure(result.error)
          }
        } finally {
          if (!revokedRef.current) setPending(false)
        }
      }

      const phase = snapshot === null ? 'idle' : snapshot.phase
      phaseRef.current = phase
      const permission = snapshot === null ? null : snapshot.permission
      const elicitation = snapshot === null ? null : snapshot.elicitation
      const connecting = phase === 'connecting'
      const working = phase === 'working'
      const connected = phase === 'ready' || working
      const permissionWaiting = permission !== null && permission !== undefined
      const elicitationWaiting = elicitation !== null && elicitation !== undefined
      const canConfigure = phase === 'ready' && pending === false && permissionWaiting === false && elicitationWaiting === false
      const projects = snapshot === null ? [] : normalizeProjects(snapshot.projects)
      const defaultDirectory = snapshot !== null && typeof snapshot.defaultDirectory === 'string' ? snapshot.defaultDirectory : ''
      const connectedDirectory = snapshot !== null && typeof snapshot.directory === 'string' && snapshot.directory !== ''
        ? snapshot.directory
        : null
      // Latest session identity for async file reads; updated in an effect so
      // the render body stays free of ref writes.
      useEffect(() => {
        stateIdentityRef.current = {
          sessionId: snapshot === null || typeof snapshot.sessionId !== 'string' ? null : snapshot.sessionId,
          directory: connectedDirectory,
        }
      }, [snapshot, connectedDirectory])
      const configOptions = snapshot === null ? [] : normalizeConfigOptions(snapshot.options)
      const directoryOptions = buildDirectoryOptions(projects, defaultDirectory, t)
      const directoryPaths = new Set(directoryOptions.map(option => option.path))
      const selectedDirectory = directoryChoice !== null && directoryPaths.has(directoryChoice)
        ? directoryChoice
        : (defaultDirectory !== '' ? defaultDirectory : (directoryOptions.length > 0 ? directoryOptions[0].path : ''))
       const registeredAdditional = normalizeProjects(snapshot?.additionalWorkspaceOptions)
       const additionalFor = (directory, choices = additionalChoices) => (choices.get(directory) ?? [])
         .filter(path => path !== directory && registeredAdditional.some(project => project.path === path))
       const chosenAdditional = additionalFor(selectedDirectory)
      const transcript = snapshot === null || !Array.isArray(snapshot.transcript) ? EMPTY_TRANSCRIPT : snapshot.transcript
      const turns = useMemo(() => transcriptTurns(transcript), [transcript])

      const syncActiveTurn = () => {
        const region = scrollRef.current
        if (region === null || turns.length === 0) return
        const readingLine = region.getBoundingClientRect().top + 24
        let left = 0
        let right = turns.length
        // Anchors follow document order. Only measure O(log n) per frame.
        while (left < right) {
          const middle = (left + right) >>> 1
          const anchor = document.getElementById(turnAnchorId(turns[middle].id))
          if (anchor !== null && anchor.getBoundingClientRect().top <= readingLine) left = middle + 1
          else right = middle
        }
        setActiveTurn(Math.max(0, left - 1))
      }

      const handleTranscriptScroll = (event) => {
        if (event.target !== event.currentTarget) return
        const region = event.currentTarget
        stickRef.current = viewing
          ? region.scrollHeight - region.scrollTop - region.clientHeight <= 12
          : isStickyFor(region.scrollHeight, region.scrollTop, region.clientHeight)
        if (stickRef.current && region.parentElement?.querySelector('.dsh-agchat-turn-nav')?.contains(document.activeElement)) {
          region.focus({ preventScroll: true })
        }
        setShowScrollBottom(!stickRef.current)
        if (stickRef.current || localHistory !== null || turns.length === 0 || turnFrameRef.current !== null) return
        turnFrameRef.current = requestAnimationFrame(() => {
          turnFrameRef.current = null
          if (!stickRef.current) syncActiveTurn()
        })
      }

      useLayoutEffect(() => {
        if (visible && showScrollBottom && localHistory === null && !stickRef.current) syncActiveTurn()
        return () => {
          if (turnFrameRef.current !== null) cancelAnimationFrame(turnFrameRef.current)
          turnFrameRef.current = null
        }
      }, [visible, showScrollBottom, localHistory === null, turns, markdown])

      const revealTranscriptNode = (target) => {
        const region = viewing ? historyPreviewScrollRef.current : scrollRef.current
        if (region === null || target === null || !region.contains(target)) return
        if (viewing) historyPreviewStickRef.current = false
        else stickRef.current = false
        const top = region.scrollTop + target.getBoundingClientRect().top - region.getBoundingClientRect().top - 12
        region.scrollTop = Math.max(0, top)
      }
      const jumpToTurn = (id) => {
        const target = document.getElementById(turnAnchorId(id))
        if (target === null) return
        revealTranscriptNode(target)
        target.focus({ preventScroll: true })
        syncActiveTurn()
      }
      // The Host exposes the saved conversation currently on screen as
      // `viewingHistory`; the page then renders that snapshot read-only and
      // never starts or resumes an agent from it.
      const viewingHistory = snapshot !== null
        && typeof snapshot.viewingHistory === 'object'
        && snapshot.viewingHistory !== null
        ? {
          id: typeof snapshot.viewingHistory.id === 'string' ? snapshot.viewingHistory.id : '',
          title: typeof snapshot.viewingHistory.title === 'string' ? snapshot.viewingHistory.title : '',
          project: typeof snapshot.viewingHistory.project === 'string' ? snapshot.viewingHistory.project : '',
          canResume: typeof snapshot.viewingHistory.nativeSessionId === 'string' && snapshot.viewingHistory.nativeSessionId !== '',
        }
        : null
      const viewing = viewingHistory !== null
      const sessionMenuOpen = visible && (sessionMenuExpanded || viewing)
      // The composer keeps exactly one plan visible: the streaming turn's own
      // plan while it runs, and a finished checklist only once every step is
      // done. Older turns and a stored history view never dock a plan.
      const canSelectConfig = connected && !viewing && !historyViewBusy
      const idleSession = snapshot !== null && phase === 'idle' ? normalizeIdleSession(snapshot.idleSession) : null
      const resumeOptionsWarning = snapshot?.resumeOptionsWarning ?? null
      const idleResumable = idleSession !== null && !viewing && !historyViewBusy
      const liveAdditionalCount = connected && Array.isArray(snapshot?.additionalDirectories)
        ? snapshot.additionalDirectories.length
        : (idleResumable && Array.isArray(snapshot?.idleSession?.additionalDirectories) ? snapshot.idleSession.additionalDirectories.length : 0)
      const syncPausable = canPauseSync({
        visible,
        snapshotReady: snapshot !== null,
        working,
        connecting,
        permissionWaiting,
        elicitationWaiting,
        pending,
        resumeBusy,
      })

      // Pause `/state` polling when idle/ready (or disconnected) after SYNC_IDLE_MS
      // of panel inactivity or when the document is hidden, never during
      // connecting / working / waiting for permission; click or send resumes.
      useEffect(() => {
        if (!syncPausable) {
          if (syncPaused && (working || connecting || permissionWaiting || elicitationWaiting)) setSyncPaused(false)
          return undefined
        }
        if (syncPaused) return undefined
        let stopped = false
        let timer = null
        const scheduleNext = () => {
          if (stopped) return
          if (timer !== null) clearTimeout(timer)
          const hidden = typeof document !== 'undefined' && document.hidden === true
          const delay = syncPauseDelayMs({
            visible,
            snapshotReady: snapshot !== null,
            working,
            connecting,
            permissionWaiting,
            elicitationWaiting,
            pending,
            resumeBusy,
            hidden,
            now: Date.now(),
            lastActivityAt: lastActivityAtRef.current,
            idleMs: SYNC_IDLE_MS,
          })
          if (delay === null) return
          if (delay === 0) {
            setSyncPaused(true)
            return
          }
          timer = setTimeout(scheduleNext, delay)
        }
        const onActivity = () => { noteSyncActivity() }
        const onVisibility = () => {
          if (typeof document !== 'undefined' && document.hidden === true) setSyncPaused(true)
        }
        scheduleNext()
        const node = pageRef.current
        if (node !== null) {
          node.addEventListener('pointerdown', onActivity, true)
          node.addEventListener('keydown', onActivity, true)
          node.addEventListener('input', onActivity, true)
          node.addEventListener('focusin', onActivity, true)
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        return () => {
          stopped = true
          if (timer !== null) clearTimeout(timer)
          if (node !== null) {
            node.removeEventListener('pointerdown', onActivity, true)
            node.removeEventListener('keydown', onActivity, true)
            node.removeEventListener('input', onActivity, true)
            node.removeEventListener('focusin', onActivity, true)
          }
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [syncPausable, syncPaused, visible, snapshot === null, working, connecting, permissionWaiting, elicitationWaiting, pending, resumeBusy, rev])
      const viewingId = viewingHistory === null ? '' : viewingHistory.id
      // The Host publishes the agent's current session title from
      // `session_info_update` (and from a resumed session's listed title).
      const sessionTitle = snapshot !== null && typeof snapshot.sessionTitle === 'string'
        && snapshot.sessionTitle.trim() !== ''
        ? snapshot.sessionTitle.trim()
        : null
      const titleChip = snapshot === null
        ? null
        : connected && sessionTitle !== null && !viewing
          ? { text: t('session.title', { title: sessionTitle }), title: sessionTitle }
          : resumed !== null && connected && !viewing
            ? { text: t('resumed.title', { title: resumed.title }), title: resumed.title }
            : connecting
              ? { text: t('session.connecting'), title: t('session.connecting') }
              : connected && !viewing
                ? { text: t('session.current'), title: connectedDirectory ?? t('session.current') }
                : idleResumable
                  ? (idleSession.title
                    ? { text: t('session.suspendedNamed', { title: idleSession.title }), title: idleSession.title }
                    : { text: t('session.suspendedTitle'), title: idleSession.directory })
                  : viewing
                  ? {
                    text: viewingHistory?.title ? viewingHistory.title : t('history.viewing'),
                    title: viewingHistory?.title || t('history.viewing'),
                  }
                  : { text: t('session.menu.label'), title: t('session.menu.open') }
      const activeTurnAt = working && !viewing ? transcript.find(entry => entry.kind === 'agent' && entry.streaming)?.at : null

      // Local elapsed timer while a turn is working; uses one-shot timeouts so
      // the diagnostics panel keeps the sole interval in the bundle.
      useEffect(() => {
        if (!Number.isFinite(activeTurnAt)) {
          setWorkingElapsedMs(null)
          return undefined
        }
        const startedAt = activeTurnAt
        let stopped = false
        let timer = null
        setWorkingElapsedMs(Math.max(0, Date.now() - startedAt))
        const tick = () => {
          if (stopped) return
          setWorkingElapsedMs(Math.max(0, Date.now() - startedAt))
          timer = setTimeout(tick, 1000)
        }
        timer = setTimeout(tick, 1000)
        return () => {
          stopped = true
          if (timer !== null) clearTimeout(timer)
        }
      }, [activeTurnAt])

      // Auto-grow the composer textarea up to 120px when not under the
      // compact software-keyboard override, and re-fit when panel width changes.
      const syncTextareaHeight = () => {
        const area = textareaRef.current
        if (area === null) return
        const root = pageRef.current
        if (root !== null && root.getAttribute('data-keyboard-open') === 'true') {
          area.style.removeProperty('height')
          return
        }
        area.style.height = 'auto'
        area.style.height = `${Math.min(120, Math.max(44, area.scrollHeight))}px`
      }
      useLayoutEffect(() => {
        syncTextareaHeight()
      }, [text, connected, viewing])
      useLayoutEffect(() => {
        const card = cardRef.current
        if (card === null || typeof ResizeObserver !== 'function') return undefined
        let lastWidth = card.clientWidth
        const observer = new ResizeObserver(() => {
          if (card.clientWidth === lastWidth) return
          lastWidth = card.clientWidth
          syncTextareaHeight()
        })
        observer.observe(card)
        return () => observer.disconnect()
      }, [])

      // Context usage rides the ordinary snapshot poll; the runtime panel only
      // reads it, so opening or closing that panel adds no request.
      const contextUsage = snapshot !== null && typeof snapshot.usage === 'object' && snapshot.usage !== null
        ? snapshot.usage
        : null
      const contextInfo = contextMetrics(contextUsage)
      // The compact ring shows only the percentage; the tooltip keeps the
      // token counts and optional cost the agent reported.
      const contextTitle = contextInfo === null
        ? ''
        : `${contextInfo.label}${contextInfo.cost === null ? '' : ` · ${contextInfo.cost}`}`
      const viewingDerived = useMemo(
        () => (viewing ? deriveTranscriptStats(transcript) : null),
        [viewing, transcript],
      )
      const sessionStats = viewing
        ? viewingDerived.sessionStats
        : {
          turns: nonNegIntOrNull(snapshot?.sessionStats?.turns) ?? 0,
          toolCalls: nonNegIntOrNull(snapshot?.sessionStats?.toolCalls) ?? 0,
          durationMs: nonNegIntOrNull(snapshot?.sessionStats?.durationMs) ?? 0,
        }
      const sessionTokenUsage = viewing
        ? viewingDerived.tokenUsage
        : normalizeSessionTokenUsage(snapshot?.tokenUsage)
      const handoffAvailable = connected
        && phase === 'ready'
        && pending === false
        && permissionWaiting === false
        && elicitationWaiting === false
        && viewing === false
        && historyViewBusy === false
        && resumeBusy === false
      const forkSupported = snapshot?.sessionCapabilities?.fork === true
      const forkMultiRoot = Array.isArray(snapshot?.additionalDirectories) && snapshot.additionalDirectories.length > 0
      const forkAvailable = connected
        && forkSupported
        && !forkMultiRoot
        && phase === 'ready'
        && pending === false
        && permissionWaiting === false
        && elicitationWaiting === false
        && viewing === false
        && historyViewBusy === false
        && resumeBusy === false
      const limits = snapshot === null || typeof snapshot.limits !== 'object' || snapshot.limits === null
        ? { maxAttachmentBytes: 262144, maxAttachments: 8 }
        : snapshot.limits
      const currentSessionId = snapshot === null || typeof snapshot.sessionId !== 'string' ? '' : snapshot.sessionId
      const currentDirectory = connectedDirectory === null ? '' : connectedDirectory
      const sessionPendingConfigs = pendingConfigsFor(draftState.pendingConfigs, currentSessionId, currentDirectory)
      const hasPendingConfigs = Object.keys(sessionPendingConfigs).length > 0
      const effectiveEdits = hasPendingConfigs ? { ...sessionPendingConfigs, ...configEdits } : configEdits
      const modelOption = configOptions.find(option => option.kind === 'model') ?? null
      const effortOption = configOptions.find(option => option.kind === 'thought_level') ?? null
      const modelName = configChoiceName(modelOption, effectiveEdits)
      const effortName = configChoiceName(effortOption, effectiveEdits)
      const modelPending = modelOption !== null && Object.prototype.hasOwnProperty.call(sessionPendingConfigs, modelOption.id)
      const effortPending = effortOption !== null && Object.prototype.hasOwnProperty.call(sessionPendingConfigs, effortOption.id)
      const pickerReason = queued => historyViewBusy ? t('history.local.busy')
        : !connected ? t('menu.needsSession') : queued ? t('menu.pendingSwitch') : ''
      // The native mode option (default / accept-edits / auto / plan) is
      // agent-advertised; the chip only reads and reuses that option.
      const modeOption = configOptions.find(option => option.kind === 'mode') ?? null
      const modeValue = modeOption === null ? 'default' : configValue(modeOption, effectiveEdits)
      const modePending = modeOption !== null && Object.prototype.hasOwnProperty.call(sessionPendingConfigs, modeOption.id)
      const modeAgentName = modeOption === null
        ? ''
        : (modeOption.choices.find(choice => choice.value === modeValue)?.name ?? '')
      const modeChipLabel = modeLabel(t, modeValue, modeAgentName)
      const modeChipAria = modePending
        ? `${t('permission.mode.aria', { mode: modeChipLabel })} · ${t('menu.pendingSwitch')}`
        : t('permission.mode.aria', { mode: modeChipLabel })
      const showModeChip = modeOption !== null || !connected
      // Attachment support is the negotiated ACP prompt capability: an agent
      // that accepts neither images nor embedded files must not offer a picker
      // that can only fail after the fact.
      const attachSupported = snapshot !== null
        && typeof snapshot.capabilities === 'object'
        && snapshot.capabilities !== null
        && (snapshot.capabilities.image === true || snapshot.capabilities.embeddedContext === true)
      const attachReason = !connected
        ? t('attach.reason.offline')
        : attachSupported !== true
          ? t('attach.reason.unsupported')
          : pending || historyViewBusy
            ? t('attach.reason.busy')
            : attachments.length >= limits.maxAttachments
              ? t('attach.reason.limit')
              : null
      const initialLoading = snapshot === null && pollError === null
      const startupFailed = snapshot === null && pollError !== null
      const stale = snapshot !== null && pollError !== null
      const dockedPlanInfo = useMemo(
        () => dockedPlan(transcript, { history: viewing, stale }),
        [transcript, viewing, stale],
      )
      const showOnboarding = snapshot !== null && phase === 'idle'
      const agentError = snapshot !== null && phase === 'error' && snapshot.error !== null && snapshot.error !== undefined
        ? {
          code: typeof snapshot.error === 'object' && typeof snapshot.error.code === 'string' ? snapshot.error.code : 'agent-exited',
          ...(snapshot.error?.code === 'auth-required' ? { authMethods: snapshot.error.authMethods } : {}),
          message: typeof snapshot.error === 'object' && typeof snapshot.error.message === 'string'
            ? snapshot.error.message
            : String(snapshot.error),
        }
        : null
      const statusLabel = initialLoading
        ? t('status.loading')
        : startupFailed || phase === 'error'
          ? t('status.error')
          : stale
            ? t('status.stale')
            : idleResumable
              ? t('status.suspended')
              : t(`status.${phase}`)
      const statusState = startupFailed || phase === 'error'
        ? 'error'
        : initialLoading
          ? 'connecting'
          : stale
            ? 'stale'
            : idleResumable
              ? 'suspended'
              : phase

      // Leaving the disconnected window makes an in-flight saved-history
      // request stale: the list and the read-only view belong to that moment,
      // so a reply that arrives after the session started must not be applied.
      // Idle <-> error stays inside the window, so a list load there keeps its
      // reply instead of hanging on a discarded token.
      useEffect(() => {
        if (phase === 'idle' || phase === 'error') return
        localHistoryTokenRef.current += 1
        historyReturnScrollRef.current = null
        setLocalHistory(null)
      }, [phase])

      // The saved-history panel is an inline dialog: move focus into it once,
      // so Escape and Tab act inside it. Closing returns focus to its trigger.
      useLayoutEffect(() => {
        if (localHistory === null) return
        const panel = localHistoryRef.current
        if (panel === null) return
        stickRef.current = false
        const region = scrollRef.current
        if (region !== null) region.scrollTop = 0
        panel.focus({ preventScroll: true })
      }, [localHistory === null])

      useLayoutEffect(() => {
        if (localHistory?.confirmId != null) localHistoryCancelRef.current?.focus()
      }, [localHistory?.confirmId])

      useEffect(() => () => clearLocalHistorySearch(), [])

      useLayoutEffect(() => {
        if (localHistory !== null || viewing || historyRestoreScrollRef.current === null) return
        const restored = historyRestoreScrollRef.current
        historyRestoreScrollRef.current = null
        const region = scrollRef.current
        if (region === null) return
        region.scrollTop = restored
        stickRef.current = isStickyFor(region.scrollHeight, region.scrollTop, region.clientHeight)
      }, [localHistory === null, viewing])

      useLayoutEffect(() => {
        if (viewingHistory === null) {
          renderedHistoryIdRef.current = null
          if (!wasViewingRef.current) return
          wasViewingRef.current = false
          if (!focusComposerRef.current && !sessionMenuOpen && localHistory === null) {
            const trigger = sessionMenuAnchor === 'composer' ? composerTriggerRef.current : sessionTriggerRef.current
            const fallback = historyOpenedFromProjectRef.current
              ? (trigger ?? sessionTriggerRef.current)
              : (localHistoryTriggerRef.current ?? trigger)
            fallback?.focus({ preventScroll: true })
          }
          return
        }
        wasViewingRef.current = true
        const preview = historyPreviewScrollRef.current
        if (preview === null || renderedHistoryIdRef.current === viewingId) return
        renderedHistoryIdRef.current = viewingId
        historyPreviewStickRef.current = true
        preview.scrollTop = preview.scrollHeight
        viewingCloseRef.current?.focus({ preventScroll: true })
      }, [viewingId, visible])

      useLayoutEffect(() => {
        const preview = historyPreviewScrollRef.current
        if (preview !== null && historyPreviewStickRef.current) preview.scrollTop = preview.scrollHeight
      }, [markdown])

      // A successful resume batches the ready snapshot and the panel close;
      // move focus into the composer in that commit so typing can continue.
      useLayoutEffect(() => {
        if (!focusComposerRef.current) return
        const area = textareaRef.current
        if (area === null || area.disabled) return
        focusComposerRef.current = false
        scrollToBottom()
        area.focus({ preventScroll: true })
        try {
          const end = typeof area.value === 'string' ? area.value.length : 0
          area.setSelectionRange(end, end)
        } catch {
          // Focus is the useful part; a caret is advisory.
        }
      }, [connected, resumed])

      // The command menu is one list of the agent's announced commands plus
      // its native model and thinking-level options. Every row comes from the
      // Host snapshot; nothing here is invented.
      const commands = snapshot === null ? [] : normalizeCommands(snapshot.commands)
      const menuQuery = menu === null ? '' : menu.query
      const menuLevel = menu === null ? 'root' : menu.level
      const menuOrigin = menu === null ? null : menu.origin
      const composerMenu = menuOrigin === 'composer' && menuLevel === 'root'
      const pickerOption = menuOrigin === 'model' ? modelOption : menuOrigin === 'effort' ? effortOption : null
      const activeOption = menuLevel === 'option' && menu !== null
        ? configOptions.find(option => option.id === menu.optionId) ?? null
        : null
      const commandRows = commands.map(command => ({
        kind: 'command',
        id: `command:${command.name}`,
        name: command.name,
        description: command.description,
        hint: command.hint,
        searchName: command.name,
        searchDetail: `${command.description} ${command.hint === null ? '' : command.hint}`,
      }))
      const optionRows = configOptions.filter(option => option.kind !== 'mode').map(option => {
        const current = option.choices.find(choice => choice.value === configValue(option, effectiveEdits))
        return {
          kind: 'option',
          id: `option:${option.id}`,
          option,
          name: configLabel(t, option),
          detail: current === undefined ? '' : current.name,
          disabled: !canSelectConfig,
          searchName: configLabel(t, option),
          searchDetail: `${option.name} ${option.description} ${current === undefined ? '' : current.name}`,
        }
      })
      // The attachment entry is the popover's first row, not a second composer
      // control. It joins the typeahead only when the query actually names it,
      // so typing a command name never leaves an unrelated first row behind.
      const attachRow = {
        kind: 'attach',
        id: 'attach',
        name: t('action.attach'),
        reason: attachReason,
        disabled: attachReason !== null,
        searchName: t('action.attach'),
        searchDetail: 'attach attachment file 附件 添加',
      }
      const shownAttach = menuLevel === 'root' ? filterMenuRows([attachRow], menuQuery) : []
      const shownCommands = menuLevel === 'root' ? filterMenuRows(commandRows, menuQuery) : []
      const shownOptions = menuLevel === 'root' ? filterMenuRows(optionRows, menuQuery) : []
      const choiceRows = activeOption === null ? [] : filterMenuRows(activeOption.choices.map(choice => {
        const current = choice.value === configValue(activeOption, effectiveEdits)
        return {
          kind: 'choice',
          id: `choice:${activeOption.id}:${choice.value}`,
          value: choice.value,
          name: choice.name,
          group: choice.group,
          current,
          disabled: !canSelectConfig,
          searchName: choice.name,
          searchDetail: choice.group,
        }
      }), menuQuery)
      const modeRows = modeOption === null ? [] : modeOption.choices.map(choice => ({
        kind: 'mode',
        id: `mode:${choice.value}`,
        value: choice.value,
        name: modeLabel(t, choice.value, choice.name),
        agentName: choice.name,
        group: choice.group,
        description: choice.description,
        current: choice.value === modeValue,
        disabled: !canSelectConfig || (pending && canConfigure),
      }))
      // Each picker reads only its own agent-advertised option.
      const sessionRow = (option, choice) => ({
        kind: 'config',
        id: `config:${option.id}:${choice.value}`,
        option,
        value: choice.value,
        name: choice.name,
        group: choice.group,
        description: choice.description,
        current: choice.value === configValue(option, effectiveEdits),
        disabled: !canSelectConfig,
        searchName: `${configLabel(t, option)} ${choice.name}`,
        searchDetail: `${option.name} ${option.description} ${choice.group} ${choice.description}`,
      })
      const pickerRows = menuLevel !== 'session' || pickerOption === null ? []
        : filterMenuRows(pickerOption.choices.map(choice => sessionRow(pickerOption, choice)), menuQuery)
      const menuRows = menuLevel === 'mode'
        ? modeRows
        : menuLevel === 'option'
          ? choiceRows
          : menuLevel === 'session'
            ? pickerRows
            : [...shownAttach, ...shownCommands, ...shownOptions]
      const menuActiveIndex = menuRows.length === 0 ? -1 : Math.min(menu === null ? 0 : menu.active, menuRows.length - 1)
      /** DOM id of one highlighted menu row, for aria-activedescendant. */
      const menuRowId = (index) => `${MENU_ROW_ID_PREFIX}${index}`

      // Drop optimistic selector values once the Host echoes them back (or
      // stops advertising that option); the Host stays the source of truth.
      useEffect(() => {
        if (snapshot === null) return
        const byId = new Map(configOptions.map(option => [option.id, option]))
        setConfigEdits(current => {
          const next = {}
          let changed = false
          for (const [id, value] of Object.entries(current)) {
            const option = byId.get(id)
            if (option !== undefined && option.currentValue !== value && option.choices.some(choice => choice.value === value)) {
              next[id] = value
            } else {
              changed = true
            }
          }
          return changed ? next : current
        })
      }, [snapshot])

      // A second-level option pane cannot outlive the option it belongs to
      // (the session ended, or the agent stopped offering it); fall back to
      // the root list instead of showing buttons that no longer mean anything.
      useEffect(() => {
        if (menu === null || menu.level !== 'option' || activeOption !== null) return
        setMenu({ ...menu, level: 'root', optionId: null, query: menu.rootQuery, rootQuery: '', active: 0 })
      }, [menu, activeOption])

      // The agent may stop advertising the current picker's option.
      useEffect(() => {
        if (menuLevel === 'session' && pickerOption === null) setMenu(null)
      }, [menuLevel, pickerOption])

      // A typed slash uses the composer itself as the filter. Other panes
      // focus their own filter (or the dialog on touch, to avoid a keyboard).
      useLayoutEffect(() => {
        if (menu === null || composerMenu) return
        const dialog = menuRef.current
        if (menuOrigin === 'mode' || menuOrigin === 'effort') {
          // The compact mode pane has no filter, so the listbox itself owns
          // the keyboard highlight (aria-activedescendant) instead of a combobox.
          const list = menuBodyRef.current
          if (list !== null && document.activeElement !== list) list.focus()
          return
        }
        if (!connected || hasCoarsePointer()) {
          if (dialog !== null && document.activeElement !== dialog) dialog.focus()
          return
        }
        const input = searchRef.current
        if (input !== null && document.activeElement !== input) input.focus()
      }, [menu === null, connected, menuOrigin, composerMenu])

      // The filter keeps focus while arrow keys move a virtual highlight, so
      // bring the highlighted row into view ourselves.
      useEffect(() => {
        if (menu === null || menuActiveIndex < 0) return
        const body = menuBodyRef.current
        if (body === null) return
        const row = body.querySelector('[data-active="true"]')
        if (row !== null && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
      }, [menu === null, menuOrigin, menuLevel, menuQuery, menuActiveIndex])

      // A pointer anywhere outside the menu closes it without stealing focus:
      // the click's own target takes focus as usual. Both triggers are
      // excluded so their own click can toggle the menu instead of closing and
      // reopening it.
      useEffect(() => {
        if (menu === null) return
        const onPointerDown = (event) => {
          const target = event.target
          if (target instanceof Node) {
            if (menuRef.current !== null && menuRef.current.contains(target)) return
            if (plusRef.current !== null && plusRef.current.contains(target)) return
            if (modelRef.current?.contains(target) || effortRef.current?.contains(target)) return
            if (modeRef.current !== null && modeRef.current.contains(target)) return
          }
          returnCaretRef.current = null
          setMenu(null)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [menu === null])

      // The runtime panel polls only while it is open. The timer is owned by
      // this effect, so closing, unmounting or an explicit retry tears it down
      // (the retry bumps the nonce and starts a fresh immediate sample).
      useEffect(() => {
        if (!diagOpen) return undefined
        let stopped = false
        const tick = async () => {
          if (diagBusyRef.current) return
          diagBusyRef.current = true
          try {
            const result = await readDiagnostics()
            if (stopped || revokedRef.current) return
            if (result.ok !== true) {
              diagSampleRef.current = null
              setDiagView({ status: 'error', data: null, cpu: '—' })
              return
            }
            const view = normalizeDiagnostics(result.value)
            if (view === null) {
              diagSampleRef.current = null
              setDiagView({ status: 'error', data: null, cpu: '—' })
              return
            }
            if (view.supported !== true) {
              diagSampleRef.current = null
              setDiagView({ status: 'unsupported', data: view, cpu: '—' })
              return
            }
            const at = Date.now()
            const previous = diagSampleRef.current
            const cpu = view.child.cpuSeconds !== null && previous !== null
              ? formatCpuPercent(view.child.cpuSeconds, previous.cpuSeconds, at - previous.at)
              : '—'
            diagSampleRef.current = view.child.cpuSeconds === null
              ? null
              : { cpuSeconds: view.child.cpuSeconds, at }
            setDiagView({ status: 'ready', data: view, cpu })
            setCliUpdateOverride(null)
          } finally {
            diagBusyRef.current = false
          }
        }
        void tick()
        const timer = setInterval(() => { void tick() }, DIAG_POLL_MS)
        return () => {
          stopped = true
          clearInterval(timer)
          diagBusyRef.current = false
          diagSampleRef.current = null
        }
      }, [diagOpen, diagNonce])

      // A pointer outside the panel or its trigger closes it without stealing
      // focus from whatever the user clicked.
      useEffect(() => {
        if (!diagOpen) return undefined
        const onPointerDown = (event) => {
          const target = event.target
          if (target instanceof Node) {
            if (diagRef.current !== null && diagRef.current.contains(target)) return
            if (diagTriggerRef.current !== null && diagTriggerRef.current.contains(target)) return
          }
          setDiagOpen(false)
          setDiagView(null)
          diagSampleRef.current = null
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [diagOpen])

      // The panel is a small dialog: move focus into it once so Escape and Tab
      // work, then return it to the trigger when it closes.
      useLayoutEffect(() => {
        if (!diagOpen) return
        const panel = diagRef.current
        if (panel !== null && document.activeElement !== panel) panel.focus()
      }, [diagOpen])

      // Close composer stat popovers on session switch or when their owning datum disappears.
      useEffect(() => {
        setStatOpen(null)
      }, [currentSessionId, viewingId])

      useEffect(() => {
        if (statOpen === 'activity' && sessionStats.turns <= 0) setStatOpen(null)
        else if (statOpen === 'usage' && sessionTokenUsage === null) setStatOpen(null)
        else if (statOpen === 'context' && (viewing || contextInfo === null)) setStatOpen(null)
      }, [statOpen, sessionStats.turns, sessionTokenUsage, viewing, contextInfo])

      // Outside pointerdown closes any open composer stat popover without stealing focus.
      useEffect(() => {
        if (statOpen === null) return undefined
        const onPointerDown = (event) => {
          const target = event.target
          if (target instanceof Node && statDockRef.current !== null && statDockRef.current.contains(target)) return
          setStatOpen(null)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [statOpen])

      const toggleStat = (kind) => {
        setStatOpen(current => (current === kind ? null : kind))
      }

      const onStatKeyDown = (event) => {
        if (statOpen === null || event.key !== 'Escape' || isComposingKey(event)) return
        event.preventDefault()
        event.stopPropagation()
        const active = statOpen
        setStatOpen(null)
        const trigger = statTriggerRefs.current[active]
        if (trigger !== null && typeof trigger.focus === 'function') trigger.focus()
      }

      // The dock rides the composer column, directly above the input card, so
      // the plan stays in view while the user reads or types below it.
      const renderPlanDock = () => {
        if (viewing || dockedPlanInfo === null) return null
         return h(PlanDock, {
           key: dockedPlanInfo.entryId,
           plan: dockedPlanInfo.plan,
           progress: dockedPlanInfo.progress,
           currentEntry: dockedPlanInfo.currentEntry,
          streaming: dockedPlanInfo.streaming,
          t,
        })
      }

      const renderComposerDock = () => {
        const hasActivity = sessionStats.turns > 0
        const hasUsage = sessionTokenUsage !== null
        const hasContext = !viewing && contextInfo !== null
        if (!hasActivity && !hasUsage && !hasContext) return null

        const activityText = sessionStats.toolCalls > 0
          ? t('stats.turnsTools', { turns: sessionStats.turns, tools: sessionStats.toolCalls })
          : t('stats.turns', { turns: sessionStats.turns })
        const activityDuration = formatCompactDuration(sessionStats.durationMs)
        const activityLabel = activityDuration === null ? activityText : `${activityText} · ${activityDuration}`
        const activityHasDialog = sessionStats.toolCalls > 0 || activityDuration !== null || hasUsage

        const usageTotalText = hasUsage
          ? t('stats.tokCount', { count: formatTokens(sessionTokenUsage.totalTokens) })
          : ''
        const usageCacheText = hasUsage && sessionTokenUsage.cacheHitPercent !== null
          ? t('stats.cacheHit', { percent: sessionTokenUsage.cacheHitPercent })
          : null
        const usageFullText = usageCacheText === null ? usageTotalText : `${usageTotalText} · ${usageCacheText}`

        let dialog = null
        if (statOpen === 'activity' && hasActivity && activityHasDialog) {
          dialog = h('div', {
            className: 'dsh-agchat-stat-panel',
            role: 'dialog',
            'aria-label': t('stats.activity.title'),
          },
          h('div', { className: 'dsh-agchat-stat-head' },
            h('span', { className: 'dsh-agchat-stat-title' }, h(GaugeIcon, { size: 14 }), t('stats.activity.title')),
            h('span', { className: 'dsh-agchat-stat-value' }, activityText)),
          h('div', { className: 'dsh-agchat-stat-rule', 'aria-hidden': 'true' }),
          h('dl', { className: 'dsh-agchat-stat-details' },
            h('dt', null, t('stats.activity.turns')),
            h('dd', null, String(sessionStats.turns)),
            h('dt', null, t('stats.activity.tools')),
            h('dd', null, String(sessionStats.toolCalls)),
            activityDuration === null ? null : h(React.Fragment, null,
              h('dt', null, t('stats.activity.duration')),
              h('dd', null, activityDuration)),
            !hasUsage ? null : h(React.Fragment, null,
              h('dt', null, t('stats.activity.output')),
              h('dd', null, t('stats.tokCount', { count: formatExactTokens(sessionTokenUsage.outputTokens) })))))
        } else if (statOpen === 'usage' && hasUsage) {
          dialog = h('div', {
            className: 'dsh-agchat-stat-panel',
            role: 'dialog',
            'aria-label': t('stats.usage.title'),
          },
          h('div', { className: 'dsh-agchat-stat-head' },
            h('span', { className: 'dsh-agchat-stat-title' }, h(DatabaseIcon, { size: 14 }), t('stats.usage.title')),
            h('span', { className: 'dsh-agchat-stat-value' }, t('stats.tokCount', { count: formatExactTokens(sessionTokenUsage.totalTokens) }))),
          h('div', { className: 'dsh-agchat-stat-rule', 'aria-hidden': 'true' }),
          h('dl', { className: 'dsh-agchat-stat-details' },
            sessionTokenUsage.cacheHitPercent === null ? null : h(React.Fragment, null,
              h('dt', null, t('stats.usage.cacheHit')),
              h('dd', null, `${sessionTokenUsage.cacheHitPercent}%`)),
            h('dt', null, t('stats.usage.input')),
            h('dd', null, t('stats.tokCount', { count: formatExactTokens(sessionTokenUsage.uncachedInputTokens) })),
            sessionTokenUsage.cachedReadTokens === null ? null : h(React.Fragment, null,
              h('dt', null, t('stats.usage.cacheRead')),
              h('dd', null, t('stats.tokCount', { count: formatExactTokens(sessionTokenUsage.cachedReadTokens) }))),
            sessionTokenUsage.cachedWriteTokens === null || sessionTokenUsage.cachedWriteTokens === 0 ? null : h(React.Fragment, null,
              h('dt', null, t('stats.usage.cacheWrite')),
              h('dd', null, t('stats.tokCount', { count: formatExactTokens(sessionTokenUsage.cachedWriteTokens) }))),
            sessionTokenUsage.thoughtTokens === null || sessionTokenUsage.thoughtTokens === 0 ? null : h(React.Fragment, null,
              h('dt', null, t('stats.usage.thought')),
              h('dd', null, t('stats.tokCount', { count: formatExactTokens(sessionTokenUsage.thoughtTokens) }))),
            h('dt', null, t('stats.usage.output')),
            h('dd', null, t('stats.tokCount', { count: formatExactTokens(sessionTokenUsage.outputTokens) }))))
        } else if (statOpen === 'context' && hasContext) {
          dialog = h('div', {
            className: 'dsh-agchat-stat-panel',
            role: 'dialog',
            'aria-label': t('composer.context', { value: contextTitle }),
          },
          h('div', { className: 'dsh-agchat-stat-head' },
            h('span', { className: 'dsh-agchat-stat-title' }, t('stats.context.headline', { percent: contextInfo.percent })),
            h('span', { className: 'dsh-agchat-stat-value' }, `${formatTokens(contextUsage.used)} / ${formatTokens(contextUsage.size)}`)),
          h('div', { className: 'dsh-agchat-context-bar', 'aria-hidden': 'true' },
            h('div', {
              className: 'dsh-agchat-context-bar-fill',
              'data-tone': contextInfo.tone,
              style: { width: `${Math.round(contextInfo.ratio * 100)}%` },
            })),
          contextInfo.cost === null ? null : h('dl', { className: 'dsh-agchat-stat-details', style: { marginTop: '10px' } },
            h('dt', null, t('stats.context.cost')),
            h('dd', null, contextInfo.cost)))
        }

        return h('div', {
          className: 'dsh-agchat-composer-dock',
          'data-composer-dock': 'true',
          ref: statDockRef,
          onKeyDown: onStatKeyDown,
        },
        !hasActivity ? null : h('span', { className: 'dsh-agchat-stat-anchor', 'data-composer-stat': 'activity' },
          activityHasDialog
            ? h('button', {
              ref: node => { statTriggerRefs.current.activity = node },
              type: 'button',
              className: 'dsh-agchat-stat-pill',
              title: activityLabel,
              'aria-label': activityLabel,
              'aria-haspopup': 'dialog',
              'aria-expanded': statOpen === 'activity',
              onClick: () => toggleStat('activity'),
            },
            h(GaugeIcon, { size: 14 }),
            h('span', { className: 'dsh-agchat-stat-label' },
              activityText,
              activityDuration === null ? null : h(React.Fragment, null,
                h('span', { className: 'dsh-agchat-stat-sep', 'aria-hidden': 'true' }, '·'),
                activityDuration)))
            : h('span', { className: 'dsh-agchat-stat-pill', title: activityLabel },
              h(GaugeIcon, { size: 14 }),
              h('span', { className: 'dsh-agchat-stat-label' }, activityText))),
        !hasUsage ? null : h('span', { className: 'dsh-agchat-stat-anchor', 'data-composer-stat': 'usage' },
          h('button', {
            ref: node => { statTriggerRefs.current.usage = node },
            type: 'button',
            className: 'dsh-agchat-stat-pill',
            title: usageFullText,
            'aria-label': usageFullText,
            'aria-haspopup': 'dialog',
            'aria-expanded': statOpen === 'usage',
            onClick: () => toggleStat('usage'),
          },
          h(DatabaseIcon, { size: 14 }),
          h('span', { className: 'dsh-agchat-stat-label' },
            usageTotalText,
            usageCacheText === null ? null : h(React.Fragment, null,
              h('span', { className: 'dsh-agchat-stat-sep', 'aria-hidden': 'true' }, '·'),
              usageCacheText)))),
        !hasContext ? null : h('span', { className: 'dsh-agchat-stat-anchor', 'data-composer-stat': 'context' },
          h('button', {
            ref: node => { statTriggerRefs.current.context = node },
            type: 'button',
            className: 'dsh-agchat-stat-pill dsh-agchat-composer-context',
            title: t('composer.context', { value: contextTitle }),
            'aria-label': t('composer.context', { value: contextTitle }),
            'aria-haspopup': 'dialog',
            'aria-expanded': statOpen === 'context',
            onClick: () => toggleStat('context'),
          },
          h('svg', {
            className: 'dsh-agchat-context-ring',
            viewBox: '0 0 16 16',
            'aria-hidden': 'true',
            focusable: 'false',
          },
          h('circle', {
            className: 'dsh-agchat-context-ring-track',
            cx: CONTEXT_RING_CENTER,
            cy: CONTEXT_RING_CENTER,
            r: CONTEXT_RING_RADIUS,
          }),
          contextInfo.ratio > 0
            ? h('circle', {
              className: 'dsh-agchat-context-ring-arc',
              cx: CONTEXT_RING_CENTER,
              cy: CONTEXT_RING_CENTER,
              r: CONTEXT_RING_RADIUS,
              'data-tone': contextInfo.tone,
              strokeDasharray: `${CONTEXT_RING_LENGTH * contextInfo.ratio} ${CONTEXT_RING_LENGTH}`,
              transform: `rotate(-90 ${CONTEXT_RING_CENTER} ${CONTEXT_RING_CENTER})`,
            })
            : null),
          h('span', { className: 'dsh-agchat-composer-context-text' }, `${contextInfo.percent}%`))),
        dialog)
      }

      // Dismiss the session dropdown popover when clicking outside it or its trigger.
      useEffect(() => {
        if (!sessionMenuOpen || viewing || historyViewBusy) return undefined
        const onPointerDown = (event) => {
          if (localOpenInFlightRef.current) return
          const target = event.target
          if (target instanceof Node) {
            if (sessionMenuRef.current !== null && sessionMenuRef.current.contains(target)) return
            if (sessionTriggerRef.current !== null && sessionTriggerRef.current.contains(target)) return
            if (composerTriggerRef.current !== null && composerTriggerRef.current.contains(target)) return
          }
          sessionMenuTokenRef.current += 1
          setSessionMenuExpanded(false)
          setSessionMenu(null)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [sessionMenuOpen, viewing, historyViewBusy])

      useLayoutEffect(() => {
        if (!sessionMenuOpen || viewing) return
        const panel = sessionMenuRef.current
        const folders = panel?.querySelectorAll('[data-project-path]') ?? []
        const returnedFolder = Array.from(folders).find(row => row.dataset.projectPath === sessionFolderPathRef.current)
        const historyRows = panel?.querySelectorAll('[data-history-id]') ?? []
        const returnedHistoryRow = Array.from(historyRows).find(row => row.dataset.historyId === sessionHistoryRowRef.current)
        const target = returnedHistoryRow ?? sessionProjectHeadingRef.current ?? returnedFolder ?? panel
        if (target !== null && document.activeElement !== target) target.focus()
      }, [sessionMenuOpen, sessionMenuAnchor, sessionMenu?.directory, viewing])

      // The secondary action menu follows the same dismissal rules as the
      // session dropdown: an outside press or Escape closes it, and focus
      // returns to the More button only for an explicit close.
      useEffect(() => {
        if (!moreOpen) return undefined
        const onPointerDown = (event) => {
          const target = event.target
          if (target instanceof Node) {
            if (moreRef.current !== null && moreRef.current.contains(target)) return
            if (moreTriggerRef.current !== null && moreTriggerRef.current.contains(target)) return
          }
          setMoreExpanded(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        return () => document.removeEventListener('pointerdown', onPointerDown, true)
      }, [moreOpen])

      useLayoutEffect(() => {
        if (!moreOpen) return
        const panel = moreRef.current
        if (panel === null) return
        const first = panel.querySelector('[role="menuitem"]:not(:disabled)')
        const target = first === null ? panel : first
        if (document.activeElement !== target) target.focus()
      }, [moreOpen])

      // Inline handoff confirmation: focus its Confirm button, and retire the
      // prompt as soon as the live session is no longer idle.
      useEffect(() => {
        if (!handoffConfirm) return
        if (handoffAvailable) return
        setHandoffConfirm(false)
        const action = handoffActionRef.current
        if (action !== null && typeof action.focus === 'function') action.focus()
      }, [handoffConfirm, handoffAvailable])

      useLayoutEffect(() => {
        if (!handoffConfirm) return
        const confirm = handoffConfirmRef.current
        if (confirm !== null && document.activeElement !== confirm) confirm.focus()
      }, [handoffConfirm])

      // Inline fork confirmation follows the same idle-only retirement and focus rule.
      useEffect(() => {
        if (handoffConfirm) setForkConfirm(false)
      }, [handoffConfirm])

      useEffect(() => {
        if (!forkConfirm) return
        if (forkAvailable) return
        setForkConfirm(false)
        const action = moreTriggerRef.current
        if (action !== null && typeof action.focus === 'function') action.focus()
      }, [forkConfirm, forkAvailable])

      useLayoutEffect(() => {
        if (!forkConfirm) return
        const confirm = forkConfirmRef.current
        if (confirm !== null && document.activeElement !== confirm) confirm.focus()
      }, [forkConfirm])

      // The handoff result is an inline panel under the header; focus it once
      // so its close control and Escape are reachable.
      useLayoutEffect(() => {
        if (handoffInfo === null) return
        const panel = handoffPanelRef.current
        if (panel !== null && document.activeElement !== panel) panel.focus()
      }, [handoffInfo === null])

      // A new live session retires stale handoff instructions.
      useEffect(() => {
        if (!connected) return
        setHandoffInfo(null)
      }, [connected])

      // Retire the inline replace-and-continue confirmation when leaving the
      // preview, switching records, or when the live session stops.
      useEffect(() => {
        if (!viewing || (!connected && !connecting)) setResumeConfirm(false)
      }, [viewingId, viewing, connected, connecting])

      useLayoutEffect(() => {
        if (resumeConfirm) resumeConfirmRef.current?.focus({ preventScroll: true })
        else if (restoreContinueFocusRef.current && !resumeBusy) {
          restoreContinueFocusRef.current = false
          viewingContinueRef.current?.focus({ preventScroll: true })
        }
      }, [resumeConfirm, resumeBusy])

      // Quota is a CLI read, not a stream. Opening the runtime panel only shows
      // the last synced result; a read starts only from the Refresh control,
      // and there is no interval. A manual refresh keeps the previous numbers
      // visible until the new snapshot (or a failure) replaces them.
      useEffect(() => {
        if (!diagOpen || usageRefreshRef.current !== true) return undefined
        usageRefreshRef.current = false
        let stopped = false
        setUsageBusy(true)
        void (async () => {
          const result = await readUsage()
          if (stopped || revokedRef.current) return
          if (diagRef.current === null) return
          if (result.value !== undefined) {
            const normalized = normalizeUsage(result.value)
            if (normalized !== null && normalized.groups.length > 0) {
              if (!normalized.stale) writePersistedUsage(sessionStore, normalized)
              setUsageView({
                status: result.ok === true ? 'ready' : 'error',
                data: normalized,
                stale: normalized.stale,
                error: result.ok === true ? null : result.error,
                restored: false,
              })
              return
            }
          }
          setUsageView(current => ({
            status: 'error',
            data: current?.data == null ? null : { ...current.data, stale: true },
            stale: current?.data != null,
            error: result.error ?? { code: 'usage-format-unsupported' },
          }))
        })().finally(() => {
          if (!stopped) setUsageBusy(false)
        })
        return () => { stopped = true }
      }, [diagOpen, usageNonce])

      /**
       * Forget one optimistic selector value.
       * @param {string} id - config option id.
       * @returns {void}
       */
      const clearConfigEdit = (id) => {
        setConfigEdits(current => {
          if (!Object.prototype.hasOwnProperty.call(current, id)) return current
          const next = { ...current }
          delete next[id]
          return next
        })
      }

      /**
       * Ask the agent to change one advertised session option, or queue it when busy.
       * @param {{id: string, currentValue: string, choices: Array<{value: string, name: string}>}} option - advertised option.
       * @param {string} value - one of its advertised choice values.
       * @returns {Promise<boolean>} true when the agent accepted (or queued) the value.
       */
      const changeConfig = async (option, value) => {
        if (!canSelectConfig) return false
        if (!canConfigure) {
          if (currentSessionId === '' || currentDirectory === '') return false
          if (value === option.currentValue) {
            draftStore.clearPendingConfigs([option.id])
          } else {
            draftStore.setPendingConfig(currentSessionId, currentDirectory, option.id, value)
          }
          setFailure(null)
          return true
        }
        wakeSync()
        draftStore.clearPendingConfigs([option.id])
        if (value === option.currentValue) return true
        setConfigEdits(current => ({ ...current, [option.id]: value }))
        setPending(true)
        setFailure(null)
        try {
          const result = await postAction('/config-option', { configId: option.id, value })
          if (revokedRef.current) return false
          clearConfigEdit(option.id)
          if (result.ok !== true) {
            setFailure(result.error)
            return false
          }
          if (typeof result.value === 'object' && result.value !== null && typeof result.value.phase === 'string') {
            // Accept only a full chat view; another shape must wait for the poll.
            advanceStateEpoch()
            setSnapshot(result.value)
          }
          return true
        } finally {
          if (!revokedRef.current) setPending(false)
        }
      }

      /**
       * Open the command menu at one offset in the draft.
       *
       * A composer-origin open filters using the slash token in the draft,
       * so dismissing the menu keeps the text the user typed. A
       * button-origin open leaves the draft alone and inserts at the last
       * collapsed caret the composer remembers.
       * @param {'composer' | 'button'} origin - what opened it.
       * @param {number} anchor - composer offset the typed token starts at.
       * @param {number} tokenEnd - composer offset just after the token.
       * @returns {void}
       */
      const openMenu = (origin, anchor, tokenEnd) => {
        returnCaretRef.current = tokenEnd
        setMenu({ level: 'root', optionId: null, query: '', rootQuery: '', active: 0, anchor, tokenEnd, origin })
      }

      /** Open the dedicated model or reasoning picker. */
      const openConfigPicker = (origin, option) => {
        if (!canSelectConfig) return
        const index = option.choices.findIndex(choice => choice.value === configValue(option, effectiveEdits))
        returnCaretRef.current = null
        setMenu({ level: 'session', optionId: option.id, query: '', rootQuery: '',
          active: index < 0 ? 0 : index, anchor: 0, tokenEnd: 0, origin })
      }

      /**
       * Open the native-mode pane of the shared popover.
       * @returns {void}
       */
      const openModeMenu = () => {
        if (modeOption === null) return
        const index = modeOption.choices.findIndex(choice => choice.value === modeValue)
        returnCaretRef.current = null
        setMenu({
          level: 'mode',
          optionId: null,
          query: '',
          rootQuery: '',
          active: index < 0 ? 0 : index,
          anchor: 0,
          tokenEnd: 0,
          origin: 'mode',
        })
      }

      /**
       * Remember the last collapsed composer caret, so the trigger inserts
       * where the user was rather than merely at the end of the draft.
       * @returns {void}
       */
      const rememberCaret = () => {
        const area = textareaRef.current
        if (area === null || area.disabled === true) return
        if (typeof area.selectionStart !== 'number') return
        if (area.selectionStart !== area.selectionEnd) return
        lastCaretRef.current = area.selectionStart
      }

      /**
       * Close the menu; the draft and the attachments stay untouched.
       * @param {boolean} restoreFocus - return focus to the composer or trigger.
       * @returns {void}
       */
      const closeMenu = (restoreFocus) => {
        const origin = menu === null ? 'composer' : menu.origin
        const caret = returnCaretRef.current
        setMenu(null)
        returnCaretRef.current = null
        if (restoreFocus !== true) return
        if (origin === 'model' || origin === 'effort') {
          (origin === 'model' ? modelRef : effortRef).current?.focus({ preventScroll: true })
          return
        }
        if (origin === 'mode') {
          if (modeRef.current !== null) modeRef.current.focus()
          return
        }
        const area = textareaRef.current
        if (origin === 'button' || area === null || area.disabled === true) {
          if (plusRef.current !== null) plusRef.current.focus()
          return
        }
        // A slash menu can close while the textarea already owns focus. In
        // that case the browser's current selection, not the saved one, wins.
        if (document.activeElement === area) return
        area.focus()
        if (caret !== null) {
          lastCaretRef.current = caret
          try {
            area.setSelectionRange(caret, caret)
          } catch {
            // A caret is advisory; the draft is unchanged.
          }
        }
      }

      /**
       * Focus the menu's filter without raising a touch keyboard.
       * @returns {void}
       */
      const focusMenuSearch = () => {
        if (hasCoarsePointer()) {
          if (menuRef.current !== null && document.activeElement !== menuRef.current) menuRef.current.focus()
          return
        }
        const input = searchRef.current
        if (input !== null && input.disabled !== true && document.activeElement !== input) input.focus()
      }

      /** Leave an option's choice pane for the root list. @returns {void} */
      const backToRoot = () => {
        if (menu === null) return
        const restored = menu.rootQuery
        // Highlight the option row where it sits in the restored, filtered
        // list instead of guessing its unfiltered position.
        const attachCount = filterMenuRows([attachRow], restored).length
        const commandCount = attachCount + filterMenuRows(commandRows, restored).length
        const optionPosition = filterMenuRows(optionRows, restored)
          .findIndex(row => row.option.id === menu.optionId)
        setMenu(current => current === null ? current : {
          ...current,
          level: 'root',
          optionId: null,
          // The submenu had its own filter; the composer token and the
          // root filter come back together, so the typed text is intact.
          query: restored,
          rootQuery: '',
          active: optionPosition < 0 ? 0 : commandCount + optionPosition,
        })
        if (menu.origin === 'composer') textareaRef.current?.focus({ preventScroll: true })
        else focusMenuSearch()
      }

      /**
       * Insert one announced command token at the menu anchor.
       *
       * A composer-origin menu replaces the "/filter" the user typed, so the
       * draft keeps its own text on either side; a button-origin menu inserts
       * at the remembered caret and only begins a new line when it must.
       * @param {string} name - command token without its leading slash.
       * @returns {void}
       */
      const insertCommand = (name) => {
        const anchor = menu === null ? text.length : menu.anchor
        const start = Math.max(0, Math.min(anchor, text.length))
        const end = menu !== null && menu.origin === 'composer'
          ? Math.max(start, Math.min(menu.tokenEnd, text.length))
          : start
        const prefix = start === 0 || text.charAt(start - 1) === '\n' ? '' : '\n'
        const token = `/${name} `
        const next = `${text.slice(0, start)}${prefix}${token}${text.slice(end)}`
        const caret = start + prefix.length + token.length
        caretRef.current = caret
        lastCaretRef.current = caret
        returnCaretRef.current = null
        setMenu(null)
        setText(next)
      }

      /**
       * Run the row the highlight (or a pointer) chose.
       * @param {object | undefined} row - menu row.
       * @returns {void}
       */
      const activateRow = (row) => {
        if (row === undefined || row === null || menu === null) return
        if (row.disabled === true) return
        if (row.kind === 'attach') {
          // The attachment entry only opens the existing hidden input; the
          // draft, the picker flow and the size/count checks stay untouched.
          closeMenu(true)
          if (fileRef.current !== null) fileRef.current.click()
          return
        }
        if (row.kind === 'command') {
          insertCommand(row.name)
          return
        }
        if (row.kind === 'option') {
          const current = configValue(row.option, effectiveEdits)
          const index = row.option.choices.findIndex(choice => choice.value === current)
          setMenu({
            ...menu,
            level: 'option',
            optionId: row.option.id,
            query: '',
            rootQuery: menu.query,
            active: index < 0 ? 0 : index,
          })
          if (!composerMenu) focusMenuSearch()
          return
        }
        if (row.kind === 'mode') {
          if (modeOption === null || row.disabled === true) return
          const option = modeOption
          if (row.value === configValue(option, effectiveEdits)) {
            closeMenu(true)
            return
          }
          // Reuse the existing native option setter: when the session is ready
          // it posts right away; while busy it queues into draftStore and
          // flushes once the active turn or permission wait ends.
          void changeConfig(option, row.value).then(() => {
            if (revokedRef.current || menuRef.current === null) return
            if (menuRef.current.getAttribute('data-pane') !== 'mode') return
            closeMenu(true)
          })
          return
        }
        if (row.kind === 'choice') {
          if (activeOption === null || !canSelectConfig) return
          // A root submenu applies (or queues while busy) the chosen value
          // through the one native setter and closes; returns to its opener.
          if (row.value !== configValue(activeOption, effectiveEdits)) void changeConfig(activeOption, row.value)
          closeMenu(true)
          return
        }
        if (row.kind === 'config') {
          const option = row.option
          if (option === null || row.disabled === true) return
          if (row.value !== configValue(option, effectiveEdits)) void changeConfig(option, row.value)
          closeMenu(true)
        }
      }

      /**
       * Handle one key press inside the open menu.
       *
       * The composer, filter or menu surface drives the virtual highlight; the
       * Back and Close buttons keep their native Enter/Space activation, and
       * Tab always keeps the browser's normal focus navigation. Escape is the
       * one dialog-wide key, so it also works from those buttons.
       * @param {object} event - React keyboard event.
       * @returns {void}
       */
      const onMenuKeyDown = (event) => {
        if (menu === null) return
        if (isComposingKey(event)) return
        if (event.key === 'Escape') {
          event.preventDefault()
          if (menuLevel === 'option') {
            backToRoot()
            return
          }
          closeMenu(true)
          return
        }
        const target = event.target
        const inComposer = composerMenu && target === textareaRef.current
        if (!inComposer && target !== searchRef.current && target !== menuRef.current && target !== menuBodyRef.current) return
        if (inComposer && (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)) return
        const jump = !inComposer && (event.key === 'Home' || event.key === 'End')
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || jump) {
          if (menuRows.length === 0) return
          event.preventDefault()
          if (jump) {
            const targetIndex = event.key === 'Home' ? 0 : menuRows.length - 1
            setMenu(current => current === null ? current : { ...current, active: targetIndex })
            return
          }
          const delta = event.key === 'ArrowDown' ? 1 : -1
          setMenu(current => {
            if (current === null) return current
            const active = Math.min(current.active, menuRows.length - 1)
            return { ...current, active: (active + delta + menuRows.length) % menuRows.length }
          })
          return
        }
        if (event.key === 'Enter') {
          if (menuActiveIndex < 0) {
            if (inComposer) {
              event.preventDefault()
              closeMenu(true)
            }
            return
          }
          event.preventDefault()
          activateRow(menuRows[menuActiveIndex])
          return
        }
        if (event.key === 'Backspace' && menuLevel === 'option' && menuQuery === '') {
          event.preventDefault()
          backToRoot()
        }
      }

      /**
       * Close the menu when focus moves to another control, leaving that
       * control in charge; a null related target (pointer or browser chrome)
       * is left to the outside-pointer handler.
       * @param {object} event - React focus event.
       * @returns {void}
       */
      const onMenuBlur = (event) => {
        if (menu === null) return
        const next = event.relatedTarget
        if (next === null || next === undefined) return
        if (next instanceof Node && menuRef.current !== null && menuRef.current.contains(next)) return
        // Each trigger owns its own toggle; let its click decide instead of
        // closing on the mousedown that moved focus to it.
        if (next instanceof Node && plusRef.current !== null && plusRef.current.contains(next)) return
        if (next instanceof Node && (modelRef.current?.contains(next) || effortRef.current?.contains(next))) return
        if (next instanceof Node && modeRef.current !== null && modeRef.current.contains(next)) return
        if (menu.origin === 'composer' && next === textareaRef.current) return
        closeMenu(false)
      }

      const onMenuQueryChange = (event) => {
        if (menu === null) return
        setMenu({ ...menu, query: event.target.value, active: 0 })
      }

      /**
       * Close the saved-history list and invalidate any list reply it waits
       * for. The stored transcript itself is unaffected.
       * @param {boolean} restoreFocus - return focus to the trigger when mounted.
       * @returns {void}
       */
      const closeLocalHistory = (restoreFocus) => {
        if (localOpenInFlightRef.current || historyViewBusy) return
        clearLocalHistorySearch()
        localHistoryTokenRef.current += 1
        historyRestoreScrollRef.current = restoreFocus ? historyReturnScrollRef.current : null
        historyReturnScrollRef.current = null
        setLocalHistory(null)
        if (restoreFocus !== true) return
        const trigger = localHistoryTriggerRef.current
        if (trigger !== null && typeof trigger.focus === 'function') trigger.focus()
      }

      /** Cancel a pending debounced saved-history search. */
      const clearLocalHistorySearch = () => {
        if (localHistorySearchTimerRef.current === null) return
        clearTimeout(localHistorySearchTimerRef.current)
        localHistorySearchTimerRef.current = null
      }

      /**
       * Ask the Host for the DSH-side conversations saved for one project.
       *
       * This never asks the agent for anything or creates an ACP session. A
       * non-empty `query` also matches stored message text on the Host, which
       * reports its own bounded scan coverage. A missing route becomes the
       * panel's "unavailable" state.
       * @param {string} directory - project the user asked about.
       * @param {string} [query] - title/body search text; empty lists everything.
       * @param {boolean} [keepRows] - keep the current rows while a search runs.
       * @returns {void}
       */
      const requestLocalHistory = (directory, query = '', keepRows = false) => {
        const token = localHistoryTokenRef.current + 1
        localHistoryTokenRef.current = token
        setLocalHistory(current => {
          if (keepRows && current !== null && current.directory === directory) {
            return { ...current, searching: true, error: null, confirmId: null, notice: null }
          }
          return {
            directory,
            status: 'loading',
            conversations: [],
            truncated: false,
            total: 0,
            searchTruncated: false,
            searching: false,
            error: null,
            openingId: null,
            deletingId: null,
            confirmId: null,
            notice: null,
          }
        })
        void (async () => {
          // The documented body key is `directory`; the Host store also
          // accepts `project`. Sending both keeps the panel working with
          // either side of that seam.
          const needle = typeof query === 'string' ? query.trim() : ''
          const body = { directory, project: directory }
          if (needle !== '') body.q = needle
          const result = await postAction('/history', body)
          if (revokedRef.current || localHistoryTokenRef.current !== token) return
          if (result.ok !== true) {
            setLocalHistory(current => {
              if (current === null) return current
              if (keepRows) return { ...current, searching: false, error: result.error }
              return {
                ...current,
                status: isMissingRouteError(result.error) ? 'unavailable' : 'error',
                error: result.error,
                searching: false,
              }
            })
            return
          }
          const listing = normalizeLocalHistory(result.value)
          if (listing === null) {
            setLocalHistory(current => current === null ? current : {
              ...current,
              status: 'error',
              searching: false,
              error: { code: 'history-invalid', message: 'the chat service returned no history list' },
            })
            return
          }
          setLocalHistory(current => current === null ? current : {
            ...current,
            status: 'ready',
            searching: false,
            conversations: listing.conversations,
            truncated: listing.truncated === true,
            total: listing.total,
            searchTruncated: listing.searchTruncated === true,
          })
        })()
      }

      /**
       * Toggle the saved-history list for the selected project.
       * @returns {void}
       */
      const toggleLocalHistory = () => {
        if (localHistory !== null) {
          closeLocalHistory(true)
          return
        }
        if (pending || resumeBusy || connected || connecting || viewing || selectedDirectory === '') return
        setMenu(null)
        setLocalHistoryQuery('')
        if (scrollRef.current !== null) historyReturnScrollRef.current = scrollRef.current.scrollTop
        requestLocalHistory(selectedDirectory)
      }

      const cancelLocalHistoryDelete = () => {
        localHistoryDeleteTriggerRef.current?.focus({ preventScroll: true })
        setLocalHistory(current => current === null ? current : { ...current, confirmId: null })
      }

      /** Escape dismisses the active control before closing the list. */
      const onLocalHistoryKeyDown = (event) => {
        if (event.key !== 'Escape' || isComposingKey(event)) return
        event.preventDefault()
        if (localHistory?.confirmId != null) {
          cancelLocalHistoryDelete()
          return
        }
        if (event.target === localHistorySearchRef.current && localHistoryQuery !== '') {
          setLocalHistoryQuery('')
          clearLocalHistorySearch()
          requestLocalHistory(localHistory.directory, '', true)
          return
        }
        closeLocalHistory(true)
      }

      /**
       * Open one saved conversation read-only.
       *
       * Only `/history/open` runs. Continuing through ACP is a separate action.
       * The reply applies only while its request generation is current:
       * unmounting, changing the project, closing the list or leaving the
       * disconnected window drops it. The busy window blocks every other
       * mutation while the round trip runs.
       * @param {{id: string, title: string}} conversation - listed conversation.
       * @param {boolean} [fromProject] - whether the project picker opened it.
       * @returns {Promise<void>} resolution after the attempt.
       */
      const openLocalConversation = async (conversation, fromProject = false) => {
        if (localOpenInFlightRef.current || historyViewBusy) return
        // The token covers project changes and the panel closing; the phase
        // snapshot covers a session starting in the same tick, before React
        // has run the invalidation effect above.
        const token = localHistoryTokenRef.current
        const phaseAtStart = phaseRef.current
        localOpenInFlightRef.current = true
        setHistoryViewBusy(true)
        setMenu(null)
        setLocalHistory(current => current === null ? current : {
          ...current,
          openingId: conversation.id,
          confirmId: null,
          error: null,
        })
        setSessionMenu(current => current === null ? current : {
          ...current,
          openingId: conversation.id,
          error: null,
        })
        const stale = () => revokedRef.current
          || localHistoryTokenRef.current !== token
          || phaseRef.current !== phaseAtStart
        try {
          const result = await postAction('/history/open', { id: conversation.id })
          if (stale()) return
          if (result.ok !== true) {
            const nextStatus = isMissingRouteError(result.error) ? 'unavailable' : 'error'
            setLocalHistory(current => current === null ? current : {
              ...current,
              openingId: null,
              status: nextStatus,
              error: result.error,
            })
            setSessionMenu(current => current === null ? current : {
              ...current,
              openingId: null,
              status: nextStatus,
              error: result.error,
            })
            return
          }
          let view = isChatView(result.value) ? result.value : null
          if (view === null) {
            const state = await readState()
            if (stale()) return
            if (state.ok !== true) {
              setLocalHistory(current => current === null ? current : {
                ...current,
                openingId: null,
                status: 'error',
                error: state.error,
              })
              setSessionMenu(current => current === null ? current : {
                ...current,
                openingId: null,
                status: 'error',
                error: state.error,
              })
              return
            }
            view = state.value
          }
          if (!fromProject) {
            setSessionMenuAnchor('header')
            closeSessionMenu(false)
          }
          localHistoryTokenRef.current += 1
          setLocalHistory(null)
          historyOpenedFromProjectRef.current = fromProject
          setFailure(null)
          advanceStateEpoch()
          setSnapshot(view)
          setMenu(null)
        } finally {
          localOpenInFlightRef.current = false
          if (!revokedRef.current) {
            setHistoryViewBusy(false)
            // A dropped reply may leave the panel open with the row still
            // marked busy; clear it so the next click is actionable.
            setLocalHistory(current => current === null || current.openingId !== conversation.id
              ? current
              : { ...current, openingId: null })
            setSessionMenu(current => current === null || current.openingId !== conversation.id
              ? current
              : { ...current, openingId: null })
          }
        }
      }

      /**
       * Close the read-only saved-history view through the Host.
       * @param {boolean} [returnToList] - reopen history for the same project.
       * @returns {Promise<void>} resolution after the attempt.
       */
      const closeViewedHistory = async (returnToList = false) => {
        if (historyViewBusy || resumeInFlightRef.current) return
        const directory = viewingHistory.project || selectedDirectory
        const phaseAtStart = phaseRef.current
        const epoch = stateEpochRef.current
        setFailure(null)
        setHistoryViewBusy(true)
        const stale = () => revokedRef.current
          || phaseRef.current !== phaseAtStart
          || stateEpochRef.current !== epoch
        try {
          const result = await postAction('/history/close', {})
          if (stale()) return
          if (result.ok !== true) {
            setFailure(result.error)
            return
          }
          let view = isChatView(result.value) ? result.value : null
          if (view === null) {
            const state = await readState()
            if (stale()) return
            if (state.ok !== true) {
              setFailure(state.error)
              return
            }
            view = state.value
          }
          advanceStateEpoch()
          setSnapshot(view)
          setResumeConfirm(false)
          if (returnToList) {
            if (sessionMenuOpen && sessionMenu !== null) return
            if (historyOpenedFromProjectRef.current || view.phase === 'ready' || view.phase === 'working' || view.phase === 'connecting') {
              setSessionMenuAnchor('header')
              setSessionMenuExpanded(true)
              requestSessionHistory(directory)
            } else {
              setLocalHistoryQuery('')
              requestLocalHistory(directory)
            }
          } else {
            closeSessionMenu(false)
          }
        } finally {
          if (!revokedRef.current) setHistoryViewBusy(false)
        }
      }

      /** Continue the native session only after the user asks from its preview. */
      const resumeViewedHistory = async (replace = false) => {
        const isLive = connected || connecting
        if (!viewingHistory?.canResume || resumeInFlightRef.current || historyViewBusy
          || pending || (isLive && replace !== true)) return
        setResumeConfirm(false)
        resumeInFlightRef.current = true
        setResumeBusy(true)
        setFailure(null)
        wakeSync()
        try {
          const payload = replace
            ? { historyId: viewingHistory.id, replace: true }
            : { historyId: viewingHistory.id }
          const result = await postAction('/resume', payload)
          if (revokedRef.current) return
          if (result.ok !== true || !isChatView(result.value)) {
            setFailure(result.ok === true
              ? { code: 'resume-invalid', message: 'the chat service returned no session view' }
              : result.error)
            if (replace) restoreContinueFocusRef.current = true
            return
          }
          advanceStateEpoch()
          setSnapshot(result.value)
          setPollError(null)
          setResumed({ id: result.value.sessionId, title: viewingHistory.title || t('history.untitled') })
          closeSessionMenu(false)
          historyReturnScrollRef.current = null
          stickRef.current = true
          focusComposerRef.current = true
        } finally {
          resumeInFlightRef.current = false
          if (!revokedRef.current) setResumeBusy(false)
        }
      }

      /** Resume one preserved session target through the Host `/resume` route. */
      const resumeSessionTarget = async (target, { focusAfter = false } = {}) => {
        if (target === null || resumeInFlightRef.current || historyViewBusy || viewing) return null
        resumeInFlightRef.current = true
        setResumeBusy(true)
        setFailure(null)
        wakeSync()
        try {
          const result = await postAction('/resume', {
            directory: target.directory,
            sessionId: target.sessionId,
          })
          if (revokedRef.current) return null
          if (result.ok !== true || !isChatView(result.value)) {
            setFailure(result.ok === true
              ? { code: 'resume-invalid', message: 'the chat service returned no session view' }
              : result.error)
            return null
          }
          advanceStateEpoch()
          setSnapshot(result.value)
          setPollError(null)
          historyReturnScrollRef.current = null
          stickRef.current = true
          if (focusAfter) focusComposerRef.current = true
          return result.value
        } finally {
          resumeInFlightRef.current = false
          if (!revokedRef.current) setResumeBusy(false)
        }
      }

      /** Reconnect to an idle-closed session on explicit user click. */
      const resumeIdleSession = async () => {
        if (!idleResumable || pending || connected || connecting) return
        const resumedView = await resumeSessionTarget(idleSession, { focusAfter: true })
        if (resumedView !== null && !revokedRef.current && resumedView.transcript?.length === 0) {
          setResumed({
            id: resumedView.sessionId,
            title: idleSession.title || t('history.untitled'),
          })
        }
      }

      /**
       * Delete one saved conversation after a second, explicit click.
       * @param {{id: string, title: string}} conversation - listed conversation.
       * @returns {void}
       */
      const deleteLocalConversation = (conversation) => {
        if (localHistory?.confirmId !== conversation.id || localHistory.deletingId !== null) return
        const token = localHistoryTokenRef.current
        // Keep focus inside the list when the confirmation controls disappear.
        localHistoryRef.current?.focus({ preventScroll: true })
        setLocalHistory(current => current === null ? current : {
          ...current,
          confirmId: null,
          deletingId: conversation.id,
          error: null,
          notice: null,
        })
        void (async () => {
          const result = await postAction('/history/delete', { id: conversation.id })
          if (revokedRef.current || localHistoryTokenRef.current !== token) return
          setLocalHistory(current => {
            if (current === null) return current
            if (result.ok !== true) return {
              ...current, deletingId: null, status: 'ready', error: result.error,
            }
            return {
              ...current,
              deletingId: null,
              status: 'ready',
              notice: t('history.local.deleted', { title: conversation.title || t('history.untitled') }),
              conversations: current.conversations.filter(entry => entry.id !== conversation.id),
            }
          })
        })()
      }

      /**
       * Close the header session-and-history dropdown popover.
       * @param {boolean} restoreFocus - return focus to the session pill trigger.
       * @returns {void}
       */
      const closeSessionMenu = (restoreFocus) => {
        sessionMenuTokenRef.current += 1
        setSessionMenuExpanded(false)
        setSessionMenu(null)
        if (restoreFocus !== true) return
        const trigger = sessionMenuAnchor === 'composer' ? composerTriggerRef.current : sessionTriggerRef.current
        if (trigger !== null && typeof trigger.focus === 'function') trigger.focus()
      }

      /**
       * Return to the folder list and invalidate an unfinished history read.
       * @returns {void}
       */
      const closeSessionProject = () => {
        if (historyViewBusy || localOpenInFlightRef.current) return
        sessionMenuTokenRef.current += 1
        sessionHistoryRowRef.current = null
        setSessionMenu(null)
      }

      /**
       * Open one project's history. Browsing never moves the live session.
       * @param {string} path - folder row that was activated.
       * @returns {void}
       */
      const selectSessionProject = (path) => {
        if (pending || historyViewBusy || localOpenInFlightRef.current || sessionMenu?.directory === path) return
        sessionHistoryRowRef.current = null
        sessionFolderPathRef.current = path
        if (!connected && !connecting && !viewing && path !== selectedDirectory) {
          localHistoryTokenRef.current += 1
          historyReturnScrollRef.current = null
          setLocalHistory(null)
          setDirectoryChoice(path)
        }
        requestSessionHistory(path)
      }

      /**
       * Load saved DSH conversations for the top session dropdown without spawning `agy`.
       * @param {string} directory - active or selected project directory, or empty string for default.
       * @returns {void}
       */
      const requestSessionHistory = (directory) => {
        const token = sessionMenuTokenRef.current + 1
        sessionMenuTokenRef.current = token
        setSessionMenu({
          directory,
          status: 'loading',
          conversations: [],
          truncated: false,
          error: null,
          openingId: null,
        })
        void (async () => {
          const payload = directory === '' ? {} : { directory, project: directory }
          const result = await postAction('/history', payload)
          if (revokedRef.current || sessionMenuTokenRef.current !== token) return
          if (result.ok !== true) {
            setSessionMenu(current => current === null ? current : {
              ...current,
              status: isMissingRouteError(result.error) ? 'unavailable' : 'error',
              error: result.error,
            })
            return
          }
          const listing = normalizeLocalHistory(result.value)
          if (listing === null) {
            setSessionMenu(current => current === null ? current : {
              ...current,
              status: 'error',
              error: { code: 'history-invalid', message: 'the chat service returned no history list' },
            })
            return
          }
          setSessionMenu(current => current === null ? current : {
            ...current,
            status: 'ready',
            conversations: listing.conversations,
            truncated: listing.truncated === true,
          })
        })()
      }

      /**
       * Toggle the session-and-history dropdown from the header pill or the
       * composer's project picker.
       * @param {'header' | 'composer'} anchor - which trigger opened it.
       * @returns {void}
       */
      const toggleSessionMenu = (anchor = 'header') => {
        if (viewing || historyViewBusy || localOpenInFlightRef.current) return
        if (sessionMenuOpen) {
          if (sessionMenuAnchor === anchor) closeSessionMenu(true)
          else setSessionMenuAnchor(anchor)
          return
        }
        if (snapshot === null) return
        closeDiagnostics(false)
        setMenu(null)
        setMoreExpanded(false)
        sessionFolderPathRef.current = null
        sessionHistoryRowRef.current = null
        setSessionMenuAnchor(anchor)
        setSessionMenuExpanded(true)
      }

      /**
       * Escape closes the session dropdown popover.
       * @param {object} event - React keyboard event.
       * @returns {void}
       */
      const onSessionMenuKeyDown = (event) => {
        if (event.key !== 'Escape' || isComposingKey(event)) return
        event.preventDefault()
        event.stopPropagation()
        if (historyViewBusy || localOpenInFlightRef.current || resumeInFlightRef.current) return
        if (viewing && resumeConfirm) {
          restoreContinueFocusRef.current = true
          setResumeConfirm(false)
        } else if (viewing) void closeViewedHistory(true)
        else if (sessionMenu !== null) closeSessionProject()
        else closeSessionMenu(true)
      }

      /**
       * Close the header's secondary action menu.
       * @param {boolean} restoreFocus - return focus to the More button.
       * @returns {void}
       */
      const closeMoreMenu = (restoreFocus) => {
        setMoreExpanded(false)
        if (restoreFocus !== true) return
        const trigger = moreTriggerRef.current
        if (trigger !== null && typeof trigger.focus === 'function') trigger.focus()
      }

      /**
       * Toggle the header's secondary action menu; the other popovers close.
       * @returns {void}
       */
      const toggleMoreMenu = () => {
        if (viewing || historyViewBusy || localOpenInFlightRef.current) return
        if (moreOpen) {
          closeMoreMenu(true)
          return
        }
        closeDiagnostics(false)
        closeSessionMenu(false)
        setMenu(null)
        setMoreExpanded(true)
      }

      /**
       * Escape closes the secondary action menu.
       * @param {object} event - React keyboard event.
       * @returns {void}
       */
      const onMoreMenuKeyDown = (event) => {
        if (event.key !== 'Escape' || isComposingKey(event)) return
        event.preventDefault()
        closeMoreMenu(true)
      }

      /**
       * Render the secondary action menu anchored under the More button.
       * @returns {object | null} menu element.
       */
      const renderMoreMenu = () => {
        if (!moreOpen) return null
        return h('div', {
          id: MORE_MENU_ID,
          ref: moreRef,
          className: 'dsh-agchat-more',
          role: 'menu',
          'aria-label': t('more.open'),
          tabIndex: -1,
          onKeyDown: onMoreMenuKeyDown,
        }, ...moreItems.map(item => h('button', {
          key: item.key,
          type: 'button',
          className: 'dsh-agchat-more-item',
          role: 'menuitem',
          'data-tone': item.tone,
          disabled: item.disabled,
          title: item.title,
          onClick: item.onClick,
        }, h(item.icon, { size: 16 }), h('span', null, item.label))))
      }

      /**
       * Start an ACP session in the chosen project using the Host's exit barrier.
       * @param {string} targetDirectory - selected project, or empty for the configured default.
       * @returns {Promise<void>} resolution after the attempt.
       */
       const createNewSession = async (targetDirectory) => {
        if (pending || resumeBusy || historyViewBusy || localOpenInFlightRef.current) return
        setResumeConfirm(false)
        closeSessionMenu(false)
        localHistoryTokenRef.current += 1
        historyReturnScrollRef.current = null
        setLocalHistory(null)
        setResumed(null)
        await run(
          async () => {
            if (viewing) {
              const closed = await postAction('/history/close', {})
              if (closed.ok !== true) return closed
            }
             const payload = targetDirectory === ''
               ? { replace: true }
               : { directory: targetDirectory, replace: true }
             const roots = additionalFor(targetDirectory)
             if (roots.length > 0) payload.additionalDirectories = roots
             return postAction('/connect', payload)
          },
          () => {
             stickRef.current = true
             focusComposerRef.current = true
             setAdditionalChoices(new Map())
          },
        )
      }

      /**
       * Open one historical conversation from the top session dropdown (read-only).
       * @param {object} entry - listed offline conversation entry.
       * @returns {void}
       */
      const openSessionHistory = (entry) => {
        if (working || connecting || permissionWaiting || elicitationWaiting || hasPendingConfigs || resumeBusy) return
        sessionHistoryRowRef.current = entry.id
        void openLocalConversation(entry, true)
      }

      /**
       * Render the top session dropdown popover with a new-session action and offline history.
       * @returns {object | null} popover element.
       */
      const renderSessionMenu = () => {
        if (!sessionMenuOpen) return null
        const turnBusy = working || connecting || permissionWaiting || elicitationWaiting || hasPendingConfigs
        const liveSession = connected || connecting
        const projectPath = sessionMenu?.directory
        const hasLiveSession = connected && connectedDirectory !== null && projectPath === connectedDirectory
        const actionBusy = historyViewBusy || pending || resumeBusy
          || sessionMenu?.status === 'loading' || sessionMenu?.openingId != null
        const historyBusy = actionBusy || turnBusy
        const replaceTarget = liveSession ? (currentSessionId || '__connecting__') : null
        const confirmReplacement = liveSession && sessionMenu?.replaceSessionId === replaceTarget
        let historyBody
        if (sessionMenu === null || sessionMenu.status === 'loading') {
          historyBody = h('div', {
            className: 'dsh-agchat-diag-status',
            role: 'status',
            'aria-live': 'polite',
          }, t('history.local.loading'))
        } else if (sessionMenu.status === 'unavailable') {
          historyBody = h('p', { className: 'dsh-agchat-session-note', role: 'status' }, t('history.local.unavailable'))
        } else {
          const failureBanner = sessionMenu.error === null
            ? null
            : h('div', { className: 'dsh-agchat-banner', role: 'alert' },
              h('span', null, isMissingRouteError(sessionMenu.error)
                ? t('history.local.unavailable')
                : errorText(t, sessionMenu.error)),
              sessionMenu.status === 'error'
                ? h('button', {
                  type: 'button',
                  className: 'dsh-agchat-button',
                  disabled: historyBusy,
                  onClick: () => requestSessionHistory(sessionMenu.directory),
                }, t('history.retry'))
                : null)
          const busyNote = turnBusy
            ? h('p', { className: 'dsh-agchat-session-note' }, t('session.menu.turnBusy'))
            : null
          const entries = sessionMenu.conversations.filter(entry => !hasLiveSession || currentSessionId === ''
            || entry.nativeSessionId !== currentSessionId)
          const listContent = entries.length === 0
            ? sessionMenu.error === null
              ? h('p', { className: 'dsh-agchat-session-note', role: 'status' }, t('session.menu.empty'))
              : null
            : h('ul', { className: 'dsh-agchat-session-list' }, entries.map(entry => {
              const name = entry.title || t('history.untitled')
              const time = formatSessionTime(entry.updatedAt)
              const opening = sessionMenu.openingId === entry.id
              return h('li', { key: entry.id },
                h('button', {
                  type: 'button',
                  className: 'dsh-agchat-session-item',
                  'data-history-id': entry.id,
                  'aria-busy': opening || undefined,
                  disabled: historyBusy,
                  title: name,
                  onClick: () => openSessionHistory(entry),
                },
                h('span', { className: 'dsh-agchat-session-item-title' }, name),
                opening
                  ? h('span', { className: 'dsh-agchat-session-item-meta', role: 'status' }, t('history.local.busy'))
                  : time === null ? null : h('time', {
                    className: 'dsh-agchat-session-item-meta',
                    dateTime: time.iso,
                    title: t('history.updated', { time: time.text }),
                  }, sessionRowTime(time))))
            }))
          const truncatedNote = sessionMenu.truncated
            ? h('p', { className: 'dsh-agchat-session-note' }, t('history.local.truncated'))
            : null
          historyBody = h(React.Fragment, null, failureBanner, busyNote, listContent, truncatedNote)
        }
        const currentProject = viewingHistory?.project || (connected || connecting ? connectedDirectory : null) || selectedDirectory
        const directoryRows = [...directoryOptions]
        for (const path of [currentProject, connected ? connectedDirectory : null, projectPath]) {
          if (typeof path !== 'string' || directoryRows.some(option => option.path === path)) continue
          directoryRows.push({ path, name: baseName(path) || path || t('project.label') })
        }
        const projectName = directoryRows.find(option => option.path === projectPath)?.name
          || baseName(projectPath ?? '') || projectPath || t('project.label')
        const liveProjectName = directoryOptions.find(option => option.path === connectedDirectory)?.name
          || baseName(connectedDirectory ?? '') || connectedDirectory || t('project.label')
        const projectList = h('ul', {
          className: 'dsh-agchat-session-list dsh-agchat-session-folders',
          'aria-label': t('project.label'),
        }, directoryRows.map(option => {
          const expanded = projectPath === option.path
          return h('li', { key: option.path },
            h('button', {
              type: 'button',
              className: 'dsh-agchat-session-item dsh-agchat-session-project',
              'data-project-path': option.path,
              'data-selected': option.path === currentProject ? 'true' : undefined,
              'aria-expanded': expanded,
              'aria-controls': expanded ? SESSION_PROJECT_ID : undefined,
              disabled: pending || historyViewBusy,
              title: option.path || option.name,
              onClick: () => selectSessionProject(option.path),
            },
            h(FolderIcon, { size: 16 }),
            h('span', { className: 'dsh-agchat-session-item-title' }, option.name),
            h(ChevronDownIcon, { size: 12 })))
        }))
        return h('div', {
          id: SESSION_MENU_ID,
          ref: sessionMenuRef,
          className: 'dsh-agchat-session-popover',
          'data-anchor': sessionMenuAnchor,
          'data-project-open': viewing || sessionMenu !== null ? 'true' : undefined,
          'data-history-preview': viewing ? 'true' : undefined,
          role: 'dialog',
          'aria-modal': 'false',
          'aria-labelledby': SESSION_MENU_TITLE_ID,
          tabIndex: -1,
          onKeyDown: onSessionMenuKeyDown,
        },
        h('div', { className: 'dsh-agchat-session-head' },
          h('div', {
            id: SESSION_MENU_TITLE_ID,
            className: 'dsh-agchat-session-title',
            title: viewing ? viewingHistory.title : undefined,
          }, viewing ? viewingHistory.title || t('history.untitled') : t('project.label')),
          viewing ? h('span', { className: 'dsh-agchat-session-preview-mark' }, t('history.viewing')) : null,
          h('button', {
            type: 'button',
            className: 'dsh-agchat-menu-icon',
            title: t(viewing ? 'history.closePreview' : 'session.menu.close'),
            'aria-label': t(viewing ? 'history.closePreview' : 'session.menu.close'),
            disabled: historyViewBusy || resumeBusy,
            onClick: () => {
              if (viewing) void closeViewedHistory()
              else if (!localOpenInFlightRef.current) closeSessionMenu(true)
            },
          }, '×')),
        !viewing && sessionMenuAnchor === 'composer'
          ? renderAdditionalWorkspaces(currentProject, pending || resumeBusy || historyViewBusy)
          : null,
        h('div', { className: 'dsh-agchat-session-panes', hidden: viewing },
          projectList,
          sessionMenu === null ? null : h('section', {
            id: SESSION_PROJECT_ID,
            className: 'dsh-agchat-session-detail',
            'aria-labelledby': SESSION_PROJECT_TITLE_ID,
          },
          h('div', { className: 'dsh-agchat-session-detail-head' },
            h('button', {
              type: 'button',
              className: 'dsh-agchat-menu-icon dsh-agchat-session-back',
              title: t('session.menu.backProjects'),
              'aria-label': t('session.menu.backProjects'),
              onClick: closeSessionProject,
            }, h(ChevronDownIcon, { size: 12 })),
            h('h3', {
              id: SESSION_PROJECT_TITLE_ID,
              ref: sessionProjectHeadingRef,
              tabIndex: -1,
              title: projectPath || undefined,
              className: 'dsh-agchat-session-title',
            }, projectName)),
          h('div', { className: 'dsh-agchat-session-actions' },
            confirmReplacement ? h('div', { role: 'group', 'aria-label': t('session.menu.new') },
              h('p', { className: 'dsh-agchat-session-note' },
                t('session.menu.replaces', { current: liveProjectName, project: projectName })),
              h('div', { className: 'dsh-agchat-session-confirm' },
                h('button', {
                  type: 'button',
                  className: 'dsh-agchat-button',
                  onClick: () => setSessionMenu(current => ({ ...current, replaceSessionId: undefined })),
                }, t('session.menu.keepCurrent')),
                h('button', {
                  type: 'button',
                  className: 'dsh-agchat-button',
                  'data-variant': 'primary',
                  disabled: actionBusy,
                  onClick: () => { void createNewSession(sessionMenu.directory) },
                }, t('session.menu.confirmNew')))) : h('button', {
              type: 'button',
              className: 'dsh-agchat-session-new',
              disabled: actionBusy,
              onClick: () => {
                if (liveSession) setSessionMenu(current => ({ ...current, replaceSessionId: replaceTarget }))
                else void createNewSession(sessionMenu.directory)
              },
             }, h(PlusIcon, { size: 15 }), t('session.menu.new')),
              sessionMenuAnchor === 'header' ? renderAdditionalWorkspaces(projectPath, actionBusy) : null),
          h('div', { className: 'dsh-agchat-session-body', key: sessionMenu.directory },
            hasLiveSession ? h('button', {
              type: 'button',
              className: 'dsh-agchat-session-item',
              'data-active': !viewing ? 'true' : undefined,
              disabled: historyViewBusy || (viewing && historyBusy),
              onClick: () => closeSessionMenu(true),
            }, h('span', { className: 'dsh-agchat-session-item-title' }, t('session.menu.live'))) : null,
            h('p', { className: 'dsh-agchat-session-note' }, t('session.menu.saved')),
            historyBody))),
        viewing ? renderHistoryPreview() : null)
      }

      /**
       * Close the runtime diagnostics panel.
       * @param {boolean} restoreFocus - return focus to the header trigger.
       * @returns {void}
       */
      const closeDiagnostics = (restoreFocus) => {
        setDiagOpen(false)
        setDiagView(null)
        diagSampleRef.current = null
        if (restoreFocus !== true) return
        const trigger = diagTriggerRef.current
        if (trigger !== null && typeof trigger.focus === 'function') trigger.focus()
      }

      /**
       * Toggle the runtime diagnostics panel.
       * @returns {void}
       */
      const toggleDiagnostics = () => {
        if (diagOpen) {
          closeDiagnostics(true)
          return
        }
        closeSessionMenu(false)
        setMenu(null)
        setMoreExpanded(false)
        setDiagView({ status: 'loading', data: null, cpu: '—' })
        diagSampleRef.current = null
        // The quota section keeps the last synced numbers across opens; only
        // the Refresh control starts a read.
        setUsageBusy(false)
        usageRefreshRef.current = false
        setDiagOpen(true)
      }

      /**
       * Open the runtime panel from a subagent badge without closing one that
       * is already open. The panel moves focus into itself on open.
       * @returns {void}
       */
      const openRuntime = () => {
        if (!diagOpen) toggleDiagnostics()
      }

      /**
       * Restart the diagnostics poll after a quiet failure.
       * @returns {void}
       */
      const retryDiagnostics = () => {
        setDiagView({ status: 'loading', data: null, cpu: '—' })
        diagSampleRef.current = null
        setDiagNonce(value => value + 1)
      }

      /**
       * Escape closes the runtime panel; it has no arrow-key list.
       * @param {object} event - React keyboard event.
       * @returns {void}
       */
      const onDiagnosticsKeyDown = (event) => {
        if (event.key !== 'Escape' || isComposingKey(event)) return
        event.preventDefault()
        closeDiagnostics(true)
      }

      /**
       * Render one labeled diagnostics value.
       * @param {string} label - localized row label.
       * @param {string | object} value - already-formatted value or link.
       * @param {string | undefined} title - optional full text for a truncated value.
       * @param {boolean} [wide] - span the entire metric grid.
       * @returns {object} React element.
       */
      const diagRow = (label, value, title, wide = false) => h('div', {
        className: 'dsh-agchat-diag-row',
        'data-wide': wide ? 'true' : undefined,
      }, h('dt', { className: 'dsh-agchat-diag-label' }, label),
      h('dd', { className: 'dsh-agchat-diag-value', title }, value))

      /**
       * Start a quota read — the only path that queries the Host, forced past
       * its cache so the numbers are as fresh as the CLI can make them.
       * @returns {void}
       */
      const refreshUsage = () => {
        if (usageBusy) return
        usageRefreshRef.current = true
        setUsageNonce(value => value + 1)
      }

      /**
       * Draw one quota ring.
       *
       * The ring is a plain SVG with its own 40-unit view box: the track circle
       * is the whole budget, the arc is what is left. Its length comes from the
       * host-reported remaining percentage, never from a locally guessed
       * denominator, and an unknown percentage leaves the track bare. The
       * visible percentage lives in the label beside this decorative graphic.
       * @param {number | null} percent - remaining share, 0-100.
       * @param {'normal' | 'warn' | 'danger' | 'unknown'} tone - theme bucket.
       * @returns {object} React element.
       */
      const usageRing = (percent, tone) => {
        const known = typeof percent === 'number' && Number.isFinite(percent)
        const share = known ? Math.max(0, Math.min(100, percent)) : 0
        const arc = (USAGE_RING_LENGTH * share) / 100
        return h('svg', {
          className: 'dsh-agchat-ring',
          viewBox: '0 0 40 40',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h('circle', {
          className: 'dsh-agchat-ring-track',
          cx: USAGE_RING_CENTER,
          cy: USAGE_RING_CENTER,
          r: USAGE_RING_RADIUS,
        }),
        known && share > 0
          ? h('circle', {
            className: 'dsh-agchat-ring-arc',
            cx: USAGE_RING_CENTER,
            cy: USAGE_RING_CENTER,
            r: USAGE_RING_RADIUS,
            'data-tone': tone,
            strokeDasharray: `${arc} ${USAGE_RING_LENGTH}`,
            transform: `rotate(-90 ${USAGE_RING_CENTER} ${USAGE_RING_CENTER})`,
          })
          : null)
      }

      /**
       * Render one quota window without presenting a past window as current.
       * @param {string} label - localized window label.
       * @param {{remainingPercent: number | null, resetsAt: string | null} | null} window - quota window.
       * @param {number} now - shared render time for the quota section.
       * @returns {object} React element.
       */
      const usageMeter = (label, window, now) => {
        const { percent, expired } = quotaWindowDisplay(window, now)
        const time = window === null || window.resetsAt === null ? null : formatSessionTime(window.resetsAt)
        const tone = usageTone(percent)
        return h('div', { className: 'dsh-agchat-usage-meter', 'data-tone': tone },
          usageRing(percent, tone),
          h('div', { className: 'dsh-agchat-usage-meter-text' },
            h('span', { className: 'dsh-agchat-usage-meter-label' }, label),
            expired
              ? h('span', { className: 'dsh-agchat-usage-meter-previous' }, t('usage.previousWindow'))
              : h(React.Fragment, null,
                h('span', { className: 'dsh-agchat-usage-meter-value' }, formatUsagePercent(percent)),
                time === null
                  ? null
                  : h('span', { className: 'dsh-agchat-usage-meter-reset' }, t('usage.reset', { time: time.text })))))
      }

      /**
       * Explain a quota failure by its stable Host code.
       *
       * Busy and unavailable are quota-specific: they say why no read was
       * started instead of showing the generic quota failure text. Unknown
       * codes keep the generic message.
       * @param {string} code - `error.code` from the Host.
       * @returns {string} localized explanation.
       */
      const usageErrorMessage = (code) => {
        if (code === 'busy') return t('usage.busy')
        if (code === 'usage-unavailable') return t('usage.unavailable')
        if (code === 'usage-format-unsupported') return t('usage.formatUnsupported')
        if (code === 'usage-cooldown') return t('usage.cooldown')
        if (code === 'process-check-unavailable') return t('usage.processCheckUnavailable')
        if (code === 'disposed') return t('usage.disposed')
        return t('usage.error')
      }

      /**
       * Explain a CLI update failure by its stable Host code.
       * @param {string} code - `error.code` from the Host.
       * @returns {string} localized explanation.
       */
      const cliUpdateErrorMessage = code => settingsCliUpdateText(t, null, null, { code })

      /**
       * Check for or install an official Antigravity CLI update.
       * @param {'check' | 'install'} kind - update operation.
       * @returns {Promise<void>} completion promise.
       */
      const runCliUpdateAction = async (kind) => {
        if (cliUpdatePending !== null) return
        setCliUpdatePending(kind)
        setCliUpdateLocalError(null)
        try {
          const result = kind === 'install'
            ? await postAction('/cli-update/install', {})
            : await postAction('/cli-update/check', {})
          if (revokedRef.current) return
          if (result.value !== undefined) {
            setCliUpdateOverride(normalizeCliUpdate(result.value))
          }
          if (result.ok !== true) {
            setCliUpdateLocalError(result.error ?? { code: 'update-failed', message: '' })
          } else {
            setDiagNonce(value => value + 1)
          }
        } finally {
          if (!revokedRef.current) setCliUpdatePending(null)
        }
      }

      /**
       * Render the plan-quota section inside the runtime popover.
       * @returns {object} React element.
       */
      const renderUsage = () => {
        const view = usageView
        const data = view === null ? null : view.data
        // This popover already re-renders for runtime readings. Quota expiry
        // is display-only; never read quota on a timer or on window rollover.
        const now = Date.now()
        const parts = []
        if (view === null) {
          parts.push(h('div', {
            className: 'dsh-agchat-diag-status',
            role: 'status',
            'aria-live': 'polite',
          }, usageBusy ? t('usage.loading') : t('usage.idle')))
        } else if (data !== null) {
          if (usageBusy) parts.push(h('div', { className: 'dsh-agchat-diag-status', role: 'status' }, t('usage.loading')))
          if (data.groups.length === 0) {
            parts.push(h('div', { className: 'dsh-agchat-usage-empty', role: 'status' }, t('usage.empty')))
          } else {
            parts.push(h('div', { className: 'dsh-agchat-usage-groups' },
              data.groups.map((group, index) => h('div', { className: 'dsh-agchat-diag-card', key: `${group.name}-${index}` },
                h('h4', { className: 'dsh-agchat-usage-group-name' }, group.name === '' ? '—' : group.name),
                h('div', { className: 'dsh-agchat-usage-meters' },
                  usageMeter(t('usage.fiveHour'), group.fiveHour, now),
                  usageMeter(t('usage.weekly'), group.weekly, now))))))
          }
          const synced = formatSessionTime(data.fetchedAt) ?? formatSessionTime(view.savedAt)
          if (synced !== null) {
            parts.push(h('div', { className: 'dsh-agchat-usage-stale', role: 'status' },
              t('usage.syncedAt', { time: synced.text })))
          }
          if (data.stale) {
            parts.push(h('div', { className: 'dsh-agchat-usage-stale', role: 'status' }, t('usage.stale')))
          }
        }
        if (view !== null && view.error !== null) {
          parts.push(h('div', { className: 'dsh-agchat-usage-error', role: 'status' },
            h('span', { title: view.error.code === 'usage-failed' ? view.error.message : undefined }, usageErrorMessage(view.error.code)),
            h('button', {
              type: 'button',
              className: 'dsh-agchat-button',
              disabled: usageBusy,
              onClick: refreshUsage,
            }, t('usage.retry'))))
        }
        return h('section', { className: 'dsh-agchat-diag-section' },
          h('div', { className: 'dsh-agchat-diag-section-head' },
            h('h3', { className: 'dsh-agchat-diag-section-title' }, t('usage.title')),
            h('button', {
              type: 'button',
              className: 'dsh-agchat-usage-refresh',
              disabled: usageBusy,
              'aria-busy': usageBusy ? 'true' : undefined,
              onClick: refreshUsage,
            }, h(RefreshIcon, { size: 12 }), t('usage.refresh'))),
          parts)
      }

      /**
       * Render the subagent launch ledger inside the runtime panel.
       *
       * Every row comes from an ACP tool call the Host bounded; the state is a
       * display inference from the launch call's status and silence, never an
       * agent-reported health value. A finished launch means the spawn returned,
       * not that the child finished, so the label stays "dispatched".
       * @returns {object} the bounded section.
       */
      const renderSubagents = () => {
        const now = Date.now()
        const rows = mergeSubagentRows(transcript, snapshot?.subagents, now)
        const protocol = rows.filter(row => row.source === 'protocol')
        const messages = snapshot?.subagents !== null && typeof snapshot?.subagents === 'object'
          && Array.isArray(snapshot.subagents.messages) ? snapshot.subagents.messages.slice(-6) : []
        const total = rows.reduce((sum, row) => sum + row.count, 0)
        const active = rows.reduce((sum, row) => (
          row.state === 'running' || row.state === 'stuck' || row.state === 'requires_action' || row.state === 'cancelling'
            ? sum + row.count
            : sum
        ), 0)
        const shown = rows.slice(0, 8)
        const summary = active > 0
          ? `${t('subagents.total', { count: total })} · ${t('subagents.active', { count: active })}`
          : t('subagents.total', { count: total })
        const sessionTitle = (sessionId) => {
          if (sessionId === null || sessionId === undefined || sessionId === '') return t('subagents.unknownParticipant')
          if (snapshot !== null && sessionId === snapshot.sessionId) return t('subagents.root')
          const row = protocol.find(candidate => candidate.sessionId === sessionId)
          if (row === undefined || (row.title === '' && row.description === '')) return t('subagents.other')
          return row.title !== '' ? row.title : row.description
        }
        return h('section', { className: 'dsh-agchat-diag-section' },
          h('div', { className: 'dsh-agchat-diag-section-head' },
            h('h3', { className: 'dsh-agchat-diag-section-title' }, t('subagents.title')),
            total === 0 ? null : h('span', { className: 'dsh-agchat-subagents-count' }, summary)),
          rows.length === 0
            ? h('div', { className: 'dsh-agchat-subagents-empty' }, t('subagents.empty'))
            : h('div', { className: 'dsh-agchat-subagents-list' },
              shown.map((row, index) => {
                const role = row.role !== undefined && row.role !== ''
                  ? row.role
                  : row.title !== '' ? row.title : t('subagents.unnamed')
                const elapsed = row.startedAt === null || row.startedAt === undefined
                  ? null
                  : formatDurationMs(Math.max(0, now - row.startedAt))
                const idle = row.idleMs === null || row.idleMs === undefined ? null : formatDurationMs(row.idleMs)
                const age = row.updatedAt === null || row.updatedAt === undefined
                  ? null
                  : formatDurationMs(Math.max(0, now - row.updatedAt))
                const prompt = typeof row.prompt === 'string' ? row.prompt : ''
                const description = typeof row.description === 'string' ? row.description : ''
                const activity = typeof row.activity === 'string' ? row.activity : ''
                const detail = prompt !== '' ? prompt : description !== '' ? description : activity
                return h('div', {
                  key: `${row.toolCallId !== '' ? row.toolCallId : row.sessionId}-${index}`,
                  className: 'dsh-agchat-subagent',
                  'data-state': row.state,
                  'data-source': row.source === 'protocol' ? 'protocol' : 'inferred',
                },
                h('div', { className: 'dsh-agchat-subagent-head' },
                  h('span', { className: 'dsh-agchat-subagent-role', title: role }, role),
                  row.count > 1 ? h('span', { className: 'dsh-agchat-subagent-count' }, `×${row.count}`) : null,
                  h('span', { className: 'dsh-agchat-subagent-state' }, t(`subagents.state.${row.state}`))),
                detail === ''
                  ? null
                  : h('div', { className: 'dsh-agchat-subagent-prompt', title: detail }, detail),
                row.source === 'protocol' && row.toolCalls > 0
                  ? h('div', { className: 'dsh-agchat-subagent-meta' },
                    h('span', null, t('subagents.tools', { count: row.toolCalls })))
                  : null,
                elapsed === null && idle === null && age === null
                  ? null
                  : h('div', { className: 'dsh-agchat-subagent-meta' },
                    elapsed === null ? null : h('span', null, t('subagents.elapsed', { time: elapsed })),
                    (row.state === 'running' || row.state === 'stuck' || row.state === 'requires_action') && idle !== null
                      ? h('span', null, t('subagents.idle', { time: idle }))
                      : null,
                    row.source === 'protocol' && age !== null
                      && row.state !== 'idle' && row.state !== 'cancelled' && row.state !== 'failed'
                      ? h('span', null, t('subagents.idle', { time: age }))
                      : null),
                row.canCancel
                  ? h('button', {
                    type: 'button',
                    className: 'dsh-agchat-subagent-cancel',
                    title: t('subagents.cancel.title'),
                    disabled: pending || row.cancelRequested === true,
                    onClick: () => void run(() => postAction('/cancel', { sessionId: row.sessionId })),
                  }, row.cancelRequested === true ? t('subagents.state.cancelling') : t('subagents.cancel'))
                  : null)
              }),
              rows.length > shown.length
                ? h('div', { className: 'dsh-agchat-subagents-more' }, t('subagents.more', { count: rows.length - shown.length }))
                : null),
          messages.length === 0
            ? null
            : h('div', { className: 'dsh-agchat-subagent-messages' },
              h('div', { className: 'dsh-agchat-subagent-messages-title' }, t('subagents.messages')),
              messages.map((message, index) => {
                const direction = snapshot !== null && message.senderSessionId === snapshot.sessionId
                  ? 'outgoing'
                  : snapshot !== null && message.recipientSessionId === snapshot.sessionId ? 'incoming' : 'peer'
                return h('div', {
                  key: `${message.sessionId}-${message.messageId}-${index}`,
                  className: 'dsh-agchat-subagent-message',
                  'data-direction': direction,
                },
                h('div', { className: 'dsh-agchat-subagent-message-route' },
                  `${sessionTitle(message.senderSessionId)} → ${sessionTitle(message.recipientSessionId)}`),
                message.text === ''
                  ? null
                  : h('div', { className: 'dsh-agchat-subagent-message-text', title: message.text }, message.text),
                message.truncated === true
                  ? h('div', { className: 'dsh-agchat-subagent-message-more' }, t('subagents.truncated'))
                  : null)
              })),
          rows.length === 0 ? null : h('div', { className: 'dsh-agchat-subagents-note' },
            protocol.length > 0 ? t('subagents.protocol.note') : t('subagents.note')))
      }

      /**
       * Render the runtime diagnostics panel, or null while it is closed.
       *
       * Every number comes from `/diagnostics` or a formatter fed by it; the
       * CPU share needs two samples and otherwise stays a dash.
       * @returns {object | null} the panel element.
       */
      const renderDiagnostics = () => {
        if (!diagOpen) return null
        const connectionParts = []
        if (snapshot !== null) {
          connectionParts.push(snapshot.mode === 'real' ? t('mode.real') : t('mode.offline'))
          if (snapshot.protocolVersion !== null && snapshot.protocolVersion !== undefined) {
            connectionParts.push(t('meta.protocol', { version: snapshot.protocolVersion }))
          }
        }
        const connectionValue = connectionParts.length === 0 ? '—' : connectionParts.join(' · ')
        let details = null
        let view = null
        if (diagView === null || diagView.status === 'loading') {
          details = h('div', { className: 'dsh-agchat-diag-status', role: 'status' }, t('diag.loading'))
        } else if (diagView.status === 'unsupported') {
          details = h('div', { className: 'dsh-agchat-diag-status', role: 'status' }, t('diag.unsupported'))
        } else if (diagView.status === 'error') {
          details = h('div', { className: 'dsh-agchat-diag-status dsh-agchat-diag-error' },
            h('span', { role: 'status' }, t('diag.error')),
            h('button', {
              type: 'button',
              className: 'dsh-agchat-button',
              onClick: retryDiagnostics,
            }, t('diag.retry')))
        } else {
          view = diagView.data
        }
        const overview = [diagRow(t('diag.connection'), connectionValue)]
        let processes = null
        if (view !== null) {
          const suspendedDiag = view.session.phase === 'idle' && idleSession !== null ? idleSession : null
          const phaseText = suspendedDiag !== null
            ? t('status.suspended')
            : view.session.phase === null
              ? '—'
              : (() => {
                const key = `status.${view.session.phase}`
                const localized = t(key)
                return localized === key ? view.session.phase : localized
              })()
          const diagIdText = suspendedDiag !== null ? shortSessionId(suspendedDiag.sessionId) : shortSessionId(view.session.sessionId)
          const diagDirectory = suspendedDiag !== null ? suspendedDiag.directory : view.session.directory
          const project = suspendedDiag !== null
            ? (baseName(suspendedDiag.directory) || suspendedDiag.directory)
            : (view.session.directory === null ? '—' : (baseName(view.session.directory) || view.session.directory))
          const sessionValue = [phaseText, diagIdText, project].join(' · ')
          const turnLabel = view.session.turn.active ? t('diag.turn.running') : t('diag.turn.idle')
          const elapsed = view.session.turn.active
            ? formatDurationMs(view.session.turn.startedAt === null
              ? null
              : Math.max(0, Date.now() - view.session.turn.startedAt))
            : null
          const turnValue = elapsed === null ? turnLabel : `${turnLabel} · ${elapsed}`
          const child = view.child
          const agy = view.agy
          const cli = view.cli
          // The session's version is the one that matters after a self-update;
          // it is only called out when it differs from the installed binary.
          const cliVersionValue = cli.runningVersion !== null && cli.runningVersion !== cli.installedVersion
            ? `${dashValue(cli.installedVersion)} · ${t('diag.cli.running', { version: cli.runningVersion })}`
            : dashValue(cli.installedVersion)
          const cliVersionNode = cli.installedVersion !== null || cli.runningVersion !== null
            ? h('a', {
              className: 'dsh-agchat-diag-link',
              href: AGY_GITHUB_URL,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: AGY_GITHUB_URL,
            }, cliVersionValue)
            : cliVersionValue
          const installed = formatSessionTime(cli.installedAt)
          overview.unshift(diagRow(t('diag.session'), sessionValue, diagDirectory ?? undefined, true))
          overview.push(
            diagRow(t('diag.turn'), turnValue),
            diagRow(t('diag.context'), formatContextUsage(contextUsage)))
          const processCard = (title, metrics, badge) => h('div', { className: 'dsh-agchat-diag-card' },
            h('h4', { className: 'dsh-agchat-diag-card-head' }, title, badge),
            h('dl', { className: 'dsh-agchat-diag-grid', 'data-columns': metrics.length === 4 ? '2' : undefined }, ...metrics))
          processes = h('section', { className: 'dsh-agchat-diag-section' },
            h('h3', { className: 'dsh-agchat-diag-section-title' }, t('diag.processes')),
            processCard(t('diag.child'), [
              diagRow(t('diag.pid'), dashValue(child.pid)),
              diagRow(t('diag.rss'), formatMegabytes(child.rssBytes)),
              diagRow(t('diag.uptime'), formatDurationMs(child.uptimeMs)),
              diagRow(t('diag.cpu'), diagView.cpu),
            ], h('span', { className: 'dsh-agchat-diag-badge', 'data-alive': child.alive ? 'true' : undefined },
              child.alive ? t('diag.child.alive') : t('diag.child.dead'))),
            processCard(t('diag.agy'), [
              diagRow(t('diag.count'), dashValue(agy.processCount)),
              diagRow(t('diag.totalRss'), formatMegabytes(agy.totalRssBytes)),
              diagRow(t('diag.foreign'), dashValue(agy.foreignCount)),
            ]),
            h('div', { className: 'dsh-agchat-diag-card' },
              h('dl', { className: 'dsh-agchat-diag-grid', 'data-columns': '2' },
                diagRow(t('diag.cli'), cliVersionNode),
                diagRow(t('diag.cli.installedAt'), installed === null ? '—' : installed.text, cli.path ?? undefined)),
              (() => {
                const cliUpdate = cliUpdateOverride ?? view.cliUpdate
                const action = cliUpdatePending ?? (cliUpdate.installing ? 'install' : cliUpdate.checking ? 'check' : null)
                const busy = action !== null
                const activeError = cliUpdateLocalError ?? (busy ? null : cliUpdate.error)
                const checkedTime = formatSessionTime(cliUpdate.checkedAt)
                let statusText = t('diag.cli.updateIdle')
                let statusTone
                if (action === 'install') {
                  statusText = t('diag.cli.updating')
                } else if (action === 'check') {
                  statusText = t('diag.cli.checking')
                } else if (!cliUpdate.supported) {
                  statusText = t('diag.cli.updateUnavailable')
                } else if (activeError !== null) {
                  statusText = cliUpdateErrorMessage(activeError.code)
                  statusTone = 'error'
                } else if (cliUpdate.updateAvailable === true && cliUpdate.latestVersion !== null) {
                  statusText = t('diag.cli.updateAvailable', { version: cliUpdate.latestVersion })
                  statusTone = 'available'
                } else if (cliUpdate.updatedAt !== null && cliUpdate.updatedToVersion !== null
                  && (cli.installedVersion === null || cli.installedVersion === cliUpdate.updatedToVersion)) {
                  statusText = t('diag.cli.updated', { version: cliUpdate.updatedToVersion })
                  statusTone = 'updated'
                } else if (cliUpdate.updateAvailable === false && cliUpdate.latestVersion !== null) {
                  statusText = t('diag.cli.upToDate', { version: cliUpdate.latestVersion })
                } else if (cliUpdate.latestVersion !== null) {
                  statusText = t('diag.cli.latestKnown', { version: cliUpdate.latestVersion })
                }
                const stopHint = cliUpdate.supported && !busy && cliUpdate.updateAvailable === true
                  && (view.session.phase !== 'idle' || (agy.processCount ?? 0) > 0)
                return h('div', { className: 'dsh-agchat-cli-update' },
                  h('div', { className: 'dsh-agchat-cli-update-bar' },
                    h('span', {
                      className: 'dsh-agchat-cli-update-text',
                      role: 'status',
                      'aria-live': 'polite',
                      'data-tone': statusTone,
                      title: activeError?.message || undefined,
                    }, statusText),
                    h('div', { className: 'dsh-agchat-cli-update-actions' },
                      h('button', {
                        type: 'button',
                        className: 'dsh-agchat-cli-update-btn',
                        disabled: busy || !cliUpdate.supported,
                        'aria-busy': action === 'check' ? 'true' : undefined,
                        onClick: () => { void runCliUpdateAction('check') },
                      }, h(RefreshIcon, { size: 12 }), t('diag.cli.checkUpdate')),
                      cliUpdate.supported && cliUpdate.updateAvailable === true && cliUpdate.latestVersion !== null
                        ? h('button', {
                          type: 'button',
                          className: 'dsh-agchat-cli-update-btn',
                          'data-variant': 'primary',
                          disabled: busy,
                          'aria-busy': action === 'install' ? 'true' : undefined,
                          onClick: () => { void runCliUpdateAction('install') },
                        }, t('diag.cli.installUpdate', { version: cliUpdate.latestVersion }))
                        : null)),
                  stopHint
                    ? h('div', { className: 'dsh-agchat-cli-update-note' }, t('diag.cli.stopBeforeUpdate'))
                    : checkedTime !== null && cliUpdate.supported && !busy && activeError === null
                      ? h('div', { className: 'dsh-agchat-cli-update-note' }, t('diag.cli.checkedAt', { time: checkedTime.text }))
                      : null)
              })()))
        }

        return h('div', {
          id: DIAG_ID,
          ref: diagRef,
          className: 'dsh-agchat-diag',
          role: 'dialog',
          'aria-modal': 'false',
          'aria-labelledby': DIAG_TITLE_ID,
          tabIndex: -1,
          onKeyDown: onDiagnosticsKeyDown,
        },
        h('div', { className: 'dsh-agchat-diag-head' },
          h(GaugeIcon, { size: 16 }),
          h('h2', { id: DIAG_TITLE_ID, className: 'dsh-agchat-diag-title' }, t('diag.title')),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-menu-icon',
            title: t('diag.close'),
            'aria-label': t('diag.close'),
            onClick: () => closeDiagnostics(true),
          }, h(CloseIcon, { size: 14 }))),
        h('div', { className: 'dsh-agchat-diag-body', tabIndex: 0, role: 'group', 'aria-labelledby': DIAG_TITLE_ID },
          h('section', { className: 'dsh-agchat-diag-section' },
            h('h3', { className: 'dsh-agchat-diag-section-title' }, t('diag.overview')),
            h('dl', { className: 'dsh-agchat-diag-card dsh-agchat-diag-grid' }, ...overview),
            details),
          renderUsage(), processes, renderSubagents()))
      }

      /**
       * Close the handoff instructions.
       * @returns {void}
       */
      const closeHandoff = () => setHandoffInfo(null)

      /**
       * Escape closes the handoff panel from inside it.
       * @param {object} event - React keyboard event.
       * @returns {void}
       */
      const onHandoffKeyDown = (event) => {
        if (event.key !== 'Escape' || isComposingKey(event)) return
        event.preventDefault()
        closeHandoff()
      }

      /**
       * Ask the Host to hand the live session off to a native terminal.
       *
       * The client never runs the command itself: the reply is shown and copied
       * only. The Host clears the session; a fresh `/state` read puts the page
       * into its disconnected state without waiting for the next poll.
       * @returns {Promise<void>} resolution after the attempt.
       */
      const requestHandoff = async () => {
        if (!handoffAvailable || pending) return
        setHandoffConfirm(false)
        setPending(true)
        setFailure(null)
        try {
          const result = await postAction('/handoff', {})
          if (revokedRef.current) return
          if (result.ok !== true) {
            setFailure(result.error)
            return
          }
          const info = normalizeHandoff(result.value)
          if (info === null) {
            setFailure({ code: 'handoff-invalid', message: 'the chat service returned no handoff command' })
            return
          }
          setHandoffInfo(info)
          advanceStateEpoch()
          const state = await readState()
          if (revokedRef.current) return
          if (state.ok === true) setSnapshot(state.value)
        } finally {
          if (!revokedRef.current) setPending(false)
        }
      }

      /**
       * Render the inline handoff confirmation (not a modal).
       * @returns {object | null} confirmation row.
       */
      const renderHandoffConfirm = () => {
        if (!handoffConfirm) return null
        return h('div', {
          className: 'dsh-agchat-handoff-confirm',
          role: 'group',
          'aria-label': t('handoff.confirm'),
        },
        h('span', { className: 'dsh-agchat-handoff-confirm-text' }, t('handoff.confirm')),
        h('button', {
          ref: handoffConfirmRef,
          type: 'button',
          className: 'dsh-agchat-button',
          'data-variant': 'primary',
          disabled: pending,
          onClick: () => { void requestHandoff() },
        }, t('handoff.confirmButton')),
        h('button', {
          type: 'button',
          className: 'dsh-agchat-button',
          disabled: pending,
          onClick: () => {
            setHandoffConfirm(false)
            const action = handoffActionRef.current
            if (action !== null && typeof action.focus === 'function') action.focus()
          },
        }, t('handoff.cancel')))
      }

      /**
       * Render the compact handoff instructions after a successful handoff.
       * @returns {object | null} panel element.
       */
      const renderHandoffPanel = () => {
        if (handoffInfo === null) return null
        return h('div', {
          ref: handoffPanelRef,
          className: 'dsh-agchat-handoff',
          role: 'region',
          'aria-label': t('handoff.title'),
          tabIndex: -1,
          onKeyDown: onHandoffKeyDown,
        },
        h('div', { className: 'dsh-agchat-handoff-head' },
          h('span', { className: 'dsh-agchat-handoff-title' }, t('handoff.title')),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-menu-icon',
            title: t('handoff.close'),
            'aria-label': t('handoff.close'),
            onClick: closeHandoff,
          }, '×')),
        h('div', { className: 'dsh-agchat-handoff-command' },
          h('code', { className: 'dsh-agchat-handoff-code' }, handoffInfo.command),
          h(CopyButton, { text: handoffInfo.command, t, label: t('handoff.copy') })),
        h('p', { className: 'dsh-agchat-handoff-guide' }, t('handoff.guidance')))
      }

      /**
       * Ask the Host to fork the idle current session onto a new ACP session id
       * on the same connection, leaving the original session untouched.
       * @returns {Promise<void>} resolution after the attempt.
       */
      const requestFork = async () => {
        if (!forkAvailable || pending || currentSessionId === '' || currentDirectory === '') return
        const sendFence = typeof snapshot?.sendFence === 'string' ? snapshot.sendFence : ''
        if (sendFence === '') return
        setForkConfirm(false)
        setHandoffConfirm(false)
        await run(
          () => postAction('/fork', {
            sendFence,
            expectSessionId: currentSessionId,
            expectDirectory: currentDirectory,
          }),
          () => {
            setHandoffInfo(null)
            setResumed(null)
            stickRef.current = true
            focusComposerRef.current = true
          },
        )
      }

      /**
       * Render the inline fork confirmation before switching to a new branch.
       * @returns {object | null} confirmation row.
       */
      const renderForkConfirm = () => {
        if (!forkConfirm) return null
        return h('div', {
          className: 'dsh-agchat-handoff-confirm',
          role: 'group',
          'aria-label': t('fork.confirm'),
        },
        h('span', { className: 'dsh-agchat-handoff-confirm-text' }, t('fork.confirm')),
        h('button', {
          ref: forkConfirmRef,
          type: 'button',
          className: 'dsh-agchat-button',
          'data-variant': 'primary',
          disabled: pending,
          onClick: () => { void requestFork() },
        }, t('fork.confirmButton')),
        h('button', {
          type: 'button',
          className: 'dsh-agchat-button',
          disabled: pending,
          onClick: () => {
            setForkConfirm(false)
            const action = moreTriggerRef.current
            if (action !== null && typeof action.focus === 'function') action.focus()
          },
        }, t('fork.cancel')))
      }

      /**
       * Render the open command menu, or null while it is closed.
       * @returns {object | null} the menu element.
       */
      const renderMenu = () => {
        if (menu === null) return null
        const optionLabel = activeOption === null ? null : configLabel(t, activeOption)
        const menuDescription = menuLevel === 'session'
          ? (pickerOption === null ? '' : pickerOption.description)
          : menuLevel === 'option' && activeOption !== null ? activeOption.description : ''
        const title = menuLevel === 'mode'
          ? t('permission.mode.title')
          : menuLevel === 'session'
            ? t(menuOrigin === 'effort' ? 'config.thought_level' : 'config.model')
            : optionLabel === null
              ? t('menu.title')
              : t('menu.choose', { label: optionLabel })
        const filterText = menuQuery.trim().replace(/^\/+/, '')
        const statusText = !connected
          ? (phase === 'connecting' ? t('menu.connecting') : t('menu.needsSession'))
          : filterText === '' && menuLevel === 'root'
            ? t('menu.none')
            : t('menu.empty')

        /**
         * Render one selectable row.
         * @param {object} row - command, option or choice row.
         * @param {number} index - position in the listbox.
         * @returns {object} React element.
         */
        const renderRow = (row, index) => {
          const selected = index === menuActiveIndex
          const disabled = row.disabled === true
          const isAttach = row.kind === 'attach'
          const rowTitle = isAttach && row.reason !== null
            ? `${row.name} — ${row.reason}`
            : row.kind === 'command' ? `/${row.name}` : row.name
          return h('div', {
            key: row.id,
            id: menuRowId(index),
            role: 'option',
            'aria-selected': selected,
            'aria-disabled': disabled ? 'true' : undefined,
            'data-active': selected ? 'true' : undefined,
            className: `dsh-agchat-menu-row${selected ? ' dsh-agchat-menu-row--active' : ''}${disabled ? ' dsh-agchat-menu-row--disabled' : ''}`,
            onMouseDown: (event) => event.preventDefault(),
            onMouseEnter: () => {
              if (menu === null || menu.active === index) return
              setMenu(currentMenu => currentMenu === null ? currentMenu : ({ ...currentMenu, active: index }))
            },
            onClick: () => activateRow(row),
          },
          isAttach
            ? h('span', { className: 'dsh-agchat-menu-row-icon', 'aria-hidden': 'true' }, h(AttachIcon, { size: 14 }))
            : row.kind === 'mode'
              ? h('span', { className: 'dsh-agchat-menu-row-icon', 'aria-hidden': 'true' }, h(PermissionModeIcon, { mode: row.value, size: 14 }))
              : null,
          h('span', { className: 'dsh-agchat-menu-row-main' },
            h('span', { className: 'dsh-agchat-menu-row-top' },
              h('span', {
                className: `dsh-agchat-menu-name${row.kind === 'command' ? ' dsh-agchat-menu-name--command' : ''}${isAttach ? ' dsh-agchat-menu-name--action' : ''}${row.kind === 'choice' || row.kind === 'mode' || row.kind === 'config' ? ' dsh-agchat-menu-name--choice' : ''}`,
                title: rowTitle,
              }, row.kind === 'command' ? `/${row.name}` : row.name),
              row.group !== undefined && row.group !== ''
                ? h('span', { className: 'dsh-agchat-menu-group-tag', title: row.group }, row.group)
                : null,
              row.kind === 'command' && row.hint !== null
                ? h('span', { className: 'dsh-agchat-menu-hint' }, row.hint)
                : row.kind === 'option' && row.detail !== ''
                  ? h('span', { className: 'dsh-agchat-menu-hint' }, row.detail)
                  : row.kind === 'mode' && row.agentName.toLowerCase() !== row.name.toLowerCase()
                    ? h('span', { className: 'dsh-agchat-menu-hint' }, row.agentName)
                    : (row.kind === 'choice' || row.kind === 'mode' || row.kind === 'config') && row.current
                      ? h('span', { className: 'dsh-agchat-sr' }, t('menu.current'))
                      : null),
            row.kind === 'command' && row.description !== ''
              ? h('span', { className: 'dsh-agchat-menu-desc' }, row.description)
              : isAttach && row.reason !== null
                ? h('span', { className: 'dsh-agchat-menu-desc' }, row.reason)
                : row.kind === 'mode' && row.description !== ''
                  ? h('span', { className: 'dsh-agchat-menu-desc' }, row.description)
                  : row.kind === 'config' && row.description !== ''
                    ? h('span', { className: 'dsh-agchat-menu-desc' }, row.description)
                    : null),
          (row.kind === 'choice' || row.kind === 'mode' || row.kind === 'config') && row.current
            ? h('span', { className: 'dsh-agchat-menu-check' }, h(CheckIcon, { size: 14 }))
            : row.kind === 'option'
              ? h('span', { className: 'dsh-agchat-menu-chevron', 'aria-hidden': 'true' }, '›')
              : null,
          row.kind === 'option' && disabled
            ? h('span', { className: 'dsh-agchat-sr' }, t('menu.busy'))
            : null)
        }

        let cursor = 0
        const attachItems = shownAttach.map(row => ({ row, index: cursor++ }))
        const commandItems = shownCommands.map(row => ({ row, index: cursor++ }))
        const optionItems = shownOptions.map(row => ({ row, index: cursor++ }))
        const choiceItems = choiceRows.map((row, index) => ({ row, index }))
        const groups = []
        if (menuLevel === 'mode') {
          groups.push(...modeRows.map((row, index) => renderRow(row, index)))
        } else if (menuLevel === 'session') {
          groups.push(...pickerRows.map(renderRow))
        } else if (menuLevel === 'option') {
          groups.push(...choiceItems.map(item => renderRow(item.row, item.index)))
        } else {
          if (attachItems.length > 0) {
            groups.push(...attachItems.map(item => renderRow(item.row, item.index)))
          }
          if (commandItems.length > 0) {
            groups.push(h('div', {
              key: 'commands',
              role: 'group',
              'aria-label': t('menu.groupCommands'),
              className: 'dsh-agchat-menu-group',
            },
            h('div', { className: 'dsh-agchat-menu-group-label', 'aria-hidden': 'true' }, t('menu.groupCommands')),
            commandItems.map(item => renderRow(item.row, item.index))))
          }
          if (optionItems.length > 0) {
            groups.push(h('div', {
              key: 'options',
              role: 'group',
              'aria-label': t('menu.groupOptions'),
              className: 'dsh-agchat-menu-group',
            },
            h('div', { className: 'dsh-agchat-menu-group-label', 'aria-hidden': 'true' }, t('menu.groupOptions')),
            optionItems.map(item => renderRow(item.row, item.index))))
          }
        }

        const body = menuRows.length === 0
          ? h('div', { key: 'body', className: 'dsh-agchat-menu-status', role: 'status' }, statusText)
          : h('div', {
            key: 'body',
            id: MENU_LIST_ID,
            ref: menuBodyRef,
            className: 'dsh-agchat-menu-body',
            role: 'listbox',
            'aria-label': title,
            tabIndex: menuLevel === 'mode' ? -1 : undefined,
            'aria-activedescendant': menuLevel === 'mode' && menuActiveIndex >= 0 ? menuRowId(menuActiveIndex) : undefined,
          }, groups)

        const searchInput = h('input', {
          ref: searchRef,
          className: 'dsh-agchat-menu-search',
          type: 'search',
          role: 'combobox',
          value: menu.query,
          placeholder: menuLevel === 'option' || menuLevel === 'session' ? t('menu.searchChoices') : t('menu.search'),
          'aria-label': t('menu.searchAria'),
          'aria-expanded': 'true',
          'aria-controls': menuRows.length === 0 ? undefined : MENU_LIST_ID,
          'aria-autocomplete': 'list',
          'aria-activedescendant': menuActiveIndex >= 0 ? menuRowId(menuActiveIndex) : undefined,
          disabled: !connected,
          autoComplete: 'off',
          spellCheck: false,
          onChange: onMenuQueryChange,
        })

        const busyNote = canConfigure === false && connected && (menuLevel === 'mode' || menuLevel === 'option' || menuLevel === 'session' || shownOptions.length > 0)
          ? t('menu.busyNote')
          : null

        return h('div', {
          id: MENU_ID,
          ref: menuRef,
          className: 'dsh-agchat-menu',
          'data-pane': menuLevel === 'mode' ? 'mode' : menuLevel === 'session' ? 'session' : undefined,
          role: 'dialog',
          'aria-modal': 'false',
          'aria-label': title,
          tabIndex: -1,
          onKeyDown: onMenuKeyDown,
          onBlur: onMenuBlur,
        },
        h('div', { key: 'head', className: 'dsh-agchat-menu-head' },
          menuLevel === 'option'
            ? h('button', {
              type: 'button',
              className: 'dsh-agchat-menu-icon',
              title: t('menu.back'),
              'aria-label': t('menu.back'),
              onClick: backToRoot,
            }, '←')
            : null,
          h('span', { className: 'dsh-agchat-menu-title' }, title),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-menu-icon',
            title: t('menu.close'),
            'aria-label': t('menu.close'),
            onClick: () => closeMenu(true),
          }, '×')),
        // Commands and session options keep one filter tree position while
        // switching panes. The compact mode pane and the short reasoning-level
        // list have no searchable text.
        composerMenu || menuLevel === 'mode' || (menuLevel === 'session' && menuOrigin === 'effort')
          ? null
          : h('div', { key: 'filter', className: 'dsh-agchat-menu-filter' }, searchInput),
        busyNote === null ? null : h('div', { key: 'note', className: 'dsh-agchat-menu-note', role: 'status' }, busyNote),
        menuDescription === '' ? null : h('div', { key: 'option-desc', className: 'dsh-agchat-menu-option-desc' }, menuDescription),
        body)
      }

      /**
       * Render the DSH-side saved-history list, or null while it is closed.
       *
       * Every row comes from `/history`; opening one only reads the stored transcript.
       * @returns {object | null} the panel element.
       */
      const renderLocalHistory = () => {
        if (localHistory === null) return null
        const projectName = baseName(localHistory.directory) || localHistory.directory
        let body
        if (localHistory.status === 'loading') {
          body = h('div', {
            className: 'dsh-agchat-history-status',
            role: 'status',
            'aria-live': 'polite',
          }, t('history.local.loading'))
        } else if (localHistory.status === 'unavailable') {
          body = h('p', { className: 'dsh-agchat-history-empty', role: 'status' }, t('history.local.unavailable'))
        } else {
          const failure = localHistory.error === null
            ? null
            : h('div', { className: 'dsh-agchat-banner', role: 'alert' },
              h('span', null, isMissingRouteError(localHistory.error)
                ? t('history.local.unavailable')
                : errorText(t, localHistory.error)),
              localHistory.status === 'error'
                ? h('button', {
                  type: 'button',
                  className: 'dsh-agchat-button',
                  onClick: () => requestLocalHistory(localHistory.directory),
                }, t('history.retry'))
                : null)
          const busy = localHistory.openingId !== null || localHistory.deletingId !== null || historyViewBusy
          const icon = (d) => h('svg', {
            width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
            'aria-hidden': 'true', focusable: 'false',
          }, h('path', { d }))
          const titleOf = conversation => conversation.title || t('history.untitled')
          const query = localHistoryQuery.trim()
          // A search reply carries the project's full count; an unfiltered
          // listing only knows the rows it returned.
          const total = Number.isSafeInteger(localHistory.total) && localHistory.total >= 0
            ? localHistory.total
            : localHistory.conversations.length
          // The Host already matched titles and message text; keep every row
          // it returned instead of filtering titles again on the page.
          const rows = localHistory.conversations.map((conversation, index) => {
            const time = formatSessionTime(conversation.updatedAt)
            const name = titleOf(conversation)
            const opening = localHistory.openingId === conversation.id
            const deleting = localHistory.deletingId === conversation.id
            const confirming = localHistory.confirmId === conversation.id
            const metaId = `${LOCAL_HISTORY_ID}-meta-${index}`
            const confirmId = `${LOCAL_HISTORY_ID}-confirm-${index}`
            const deleteLabel = confirming ? t('history.local.cancelDelete') : t('history.local.deleteNamed', { title: name })
            return h('li', { key: conversation.id, className: 'dsh-agchat-local-row', 'data-opening': opening || undefined },
              h('div', { className: 'dsh-agchat-local-row-main' },
                h('button', {
                  type: 'button',
                  className: 'dsh-agchat-local-open',
                  disabled: busy,
                  'aria-label': t('history.local.openNamed', { title: name }),
                  'aria-describedby': metaId,
                  title: name,
                  onClick: () => {
                    localHistoryRef.current?.focus({ preventScroll: true })
                    void openLocalConversation(conversation)
                  },
                },
                h('span', { className: 'dsh-agchat-local-mark' }, icon('M4 5h16v11H9l-5 4zM8 9h8m-8 3h5')),
                h('span', { className: 'dsh-agchat-local-copy' },
                  h('span', { className: 'dsh-agchat-local-title' }, name),
                  h('span', { id: metaId, className: 'dsh-agchat-local-meta' },
                    h('span', { className: 'dsh-agchat-local-message-count' }, t('history.local.messageCount', { count: conversation.messageCount })),
                    time === null ? null : h('time', { dateTime: time.iso }, t('history.updated', { time: time.text })))),
                h('span', { className: 'dsh-agchat-local-view', 'aria-hidden': 'true' },
                  h('span', null, t('history.local.view')), icon('m10 6 6 6-6 6'))),
                h('button', {
                  ref: confirming ? localHistoryDeleteTriggerRef : undefined,
                  type: 'button',
                  className: 'dsh-agchat-button dsh-agchat-local-delete',
                  disabled: busy,
                  'aria-expanded': confirming,
                  'aria-controls': confirming ? confirmId : undefined,
                  title: confirming ? t('history.local.cancelDelete') : t('history.local.delete'),
                  'aria-label': deleteLabel,
                  onClick: () => {
                    if (confirming) cancelLocalHistoryDelete()
                    else setLocalHistory(current => current === null ? current : { ...current, confirmId: conversation.id })
                  },
                }, icon('M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5'))),
              confirming ? h('div', { id: confirmId, className: 'dsh-agchat-local-confirm' },
                h('span', { className: 'dsh-agchat-local-confirm-text', id: `${confirmId}-note` }, t('history.local.deleteNote', { title: name })),
                h('button', {
                  ref: localHistoryCancelRef, type: 'button', className: 'dsh-agchat-button',
                  'aria-describedby': `${confirmId}-note`, onClick: cancelLocalHistoryDelete,
                }, t('history.local.cancelDelete')),
                h('button', {
                  type: 'button', className: 'dsh-agchat-button dsh-agchat-local-danger',
                  'aria-label': t('history.local.deleteConfirmNamed', { title: name }),
                  'aria-describedby': `${confirmId}-note`,
                  onClick: () => deleteLocalConversation(conversation),
                }, t('history.local.deleteConfirm'))) : null,
              opening || deleting ? h('div', { className: 'dsh-agchat-local-confirm' },
                h('span', { className: 'dsh-agchat-local-confirm-text' }, t(opening ? 'history.local.busy' : 'history.local.deleting'))) : null)
          })
          const updateQuery = (value) => {
            setLocalHistoryQuery(value)
            setLocalHistory(current => current === null ? current : { ...current, confirmId: null, notice: null })
            // Title-only filtering was instant but blind to message text. Ask
            // the Host after a short pause instead, keeping the current rows
            // visible while the search request is in flight.
            clearLocalHistorySearch()
            const directory = localHistory.directory
            localHistorySearchTimerRef.current = setTimeout(() => {
              localHistorySearchTimerRef.current = null
              requestLocalHistory(directory, value, true)
            }, LOCAL_HISTORY_SEARCH_MS)
          }
          body = h('div', { className: 'dsh-agchat-history-body' },
            failure,
            total > 0 || localHistoryQuery !== '' ? h('div', { className: 'dsh-agchat-local-filter' },
              h('input', {
                ref: localHistorySearchRef, type: 'text', className: 'dsh-agchat-menu-search',
                placeholder: t('history.local.search'), 'aria-label': t('history.local.search'),
                value: localHistoryQuery, disabled: busy,
                onChange: event => updateQuery(event.currentTarget.value),
              }),
              localHistoryQuery === '' ? null : h('button', {
                type: 'button', className: 'dsh-agchat-button', disabled: busy,
                'aria-label': t('history.local.clear'), title: t('history.local.clear'),
                onClick: () => { updateQuery(''); localHistorySearchRef.current?.focus() },
              }, '×')) : null,
            h('p', { className: 'dsh-agchat-local-summary' },
              total === 0 && localHistory.status === 'ready' ? t('history.local.empty')
                : query !== '' && rows.length === 0 ? t('history.local.noResults')
                  : query !== '' ? t('history.local.matches', { count: rows.length, total })
                    : total > 0 ? t('history.local.count', { count: total }) : null),
            h('span', { className: 'dsh-agchat-sr', role: 'status' },
              localHistory.openingId !== null ? t('history.local.busy')
                : localHistory.deletingId !== null ? t('history.local.deleting') : null),
            localHistory.notice ? h('p', { className: 'dsh-agchat-local-summary', role: 'status' }, localHistory.notice) : null,
            rows.length === 0 ? null : h('ul', { className: 'dsh-agchat-history-list' }, rows),
            localHistory.searchTruncated === true
              ? h('p', { className: 'dsh-agchat-local-truncated', role: 'status' }, t('history.local.searchTruncated'))
              : null,
            localHistory.truncated === true
              ? h('p', { className: 'dsh-agchat-local-truncated', role: 'status' }, t('history.local.truncated'))
              : null)
        }

        return h('div', {
          id: LOCAL_HISTORY_ID,
          ref: localHistoryRef,
          className: 'dsh-agchat-history dsh-agchat-local-history',
          role: 'dialog',
          'aria-modal': 'false',
          'aria-labelledby': LOCAL_HISTORY_TITLE_ID,
          'aria-describedby': LOCAL_HISTORY_NOTE_ID,
          'aria-busy': localHistory.status === 'loading' || localHistory.searching === true || localHistory.openingId !== null || historyViewBusy || localHistory.deletingId !== null ? 'true' : undefined,
          tabIndex: -1,
          onKeyDown: onLocalHistoryKeyDown,
        },
        h('div', { className: 'dsh-agchat-history-head' },
          h('div', { className: 'dsh-agchat-history-heading' },
            h('h2', { id: LOCAL_HISTORY_TITLE_ID, className: 'dsh-agchat-history-title' }, t('history.local.title')),
            h('div', {
              className: 'dsh-agchat-history-project',
              title: localHistory.directory,
            }, t('history.project', { name: projectName }))),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-button dsh-agchat-history-close',
            title: t('history.close'),
            'aria-label': t('history.close'),
            disabled: historyViewBusy,
            onClick: () => closeLocalHistory(true),
          }, '×')),
        h('p', { id: LOCAL_HISTORY_NOTE_ID, className: 'dsh-agchat-history-note' }, t('history.local.note')),
        body)
      }

      /**
       * Read selected or pasted files into bounded base64 attachments.
       * @param {File[]} files - candidate files.
       * @returns {Promise<void>} resolution after reading.
       */
      const queueFiles = async (files) => {
        if (files.length === 0) return
        if (readingRef.current > 0) {
          setFailure({ code: 'attach-reading', message: t('attach.reading') })
          return
        }
        const room = Math.max(0, limits.maxAttachments - attachments.length)
        if (room === 0) {
          setFailure({ code: 'attachment-count', message: t('attach.reason.limit') })
          return
        }
        const candidates = files.slice(0, room)
        const truncated = files.length > candidates.length
        const identity = stateIdentityRef.current
        readingRef.current += 1
        setReadingFiles(count => count + 1)
        try {
          const next = []
          let rejected = null
          for (const file of candidates) {
            if (file.size > limits.maxAttachmentBytes) {
              rejected = { code: 'attachment-too-large', message: file.name || 'image' }
              continue
            }
            let data
            try {
              data = toBase64(new Uint8Array(await file.arrayBuffer()))
            } catch {
              rejected = { code: 'attachment-invalid', message: file.name || 'image' }
              continue
            }
            const mimeType = file.type === '' ? 'application/octet-stream' : file.type
            const name = typeof file.name === 'string' && file.name.trim() !== ''
              ? file.name
              : (mimeType.startsWith('image/') ? `pasted-image.${mimeType.slice(6).split('+')[0] || 'png'}` : 'pasted-file')
            next.push({
              key: `${Date.now()}-${name}-${next.length}`,
              name,
              mimeType,
              size: file.size,
              data,
            })
          }
          if (revokedRef.current) return
          const current = stateIdentityRef.current
          if (current.sessionId !== identity.sessionId || current.directory !== identity.directory) {
            setFailure({
              code: 'attachment-session-changed',
              message: 'the session or workspace changed while the file was read',
            })
            return
          }
          if (truncated) {
            setFailure({
              code: 'attachment-truncated',
              message: t('attach.truncated', { max: limits.maxAttachments }),
            })
          } else if (rejected !== null) {
            setFailure(rejected)
          }
          if (next.length > 0) {
            setAttachments(currentAttachments => currentAttachments.concat(next).slice(0, limits.maxAttachments))
          }
        } finally {
          readingRef.current = Math.max(0, readingRef.current - 1)
          if (!revokedRef.current) setReadingFiles(count => Math.max(0, count - 1))
        }
      }

      /**
       * Read the chosen files into base64 attachments.
       * @param {Event} event - file input change event.
       * @returns {Promise<void>} resolution after reading.
       */
      const addFiles = async (event) => {
        const input = event.target
        const files = input.files === null ? [] : Array.from(input.files)
        input.value = ''
        await queueFiles(files)
      }

      /**
       * Attach pasted clipboard files (such as screenshots) directly.
       * @param {object} event - React clipboard event.
       * @returns {void}
       */
      const onComposerPaste = (event) => {
        if ((!connected && !idleResumable) || viewing || historyViewBusy) return
        const clipboard = event.clipboardData
        if (clipboard === null || clipboard === undefined) return
        const files = clipboard.files && clipboard.files.length > 0
          ? Array.from(clipboard.files)
          : Array.from(clipboard.items ?? [])
            .filter(item => item.kind === 'file')
            .map(item => item.getAsFile())
            .filter(Boolean)
        if (files.length === 0) return
        event.preventDefault()
        if (pending || resumeBusy) {
          setFailure({ code: 'attachment-busy', message: t('attach.reason.busy') })
          return
        }
        // An idle session no longer carries a capability snapshot. The host
        // validates the images on Send after the original session is resumed.
        if (connected && attachSupported !== true) {
          setFailure({ code: 'attachment-image-unsupported', message: t('attach.reason.unsupported') })
          return
        }
        void queueFiles(files)
      }

      /**
       * Forget a finished attempt unless its delivery is still unknowable.
       * @param {{current: object | null}} ref - attempt ref for this entry point.
       * @param {{ok?: boolean, handled?: boolean, error?: {code?: string}}} result - send outcome.
       * @returns {void}
       */
      const settleSubmission = (ref, result) => {
        if (result === null || typeof result !== 'object') {
          ref.current = null
          return
        }
        if (result.ok === true || result.handled === true) {
          ref.current = null
          return
        }
        // A retry of an attempt that may already have landed keeps its key
        // even when this later attempt was refused: the refusal says nothing
        // about the first delivery.
        if (result.uncertain === true) return
        // Keep the key for a transport failure that cannot prove refusal, and
        // for a reconnect that makes the old attempt impossible to verify.
        if (result.error?.code !== 'possibly-sent' && result.error?.code !== 'send-uncertain'
          && !isAmbiguousSendFailure(result.error?.code)) {
          ref.current = null
        }
      }

      /**
       * Send one prompt bound to the connection, session and workspace the
       * page currently shows, with a stable key for this draft attempt.
       *
       * A definitive not-connected answer is the only failure retried
       * automatically, and it re-proves with the retained idle ledger that the
       * older attempt never landed before resuming and using the new fence.
       * @param {string} promptText - user text.
       * @param {Array<object>} payload - attachment payloads.
       * @param {{current: object | null}} attemptRef - remembered attempt for this entry point.
       * @param {string | null} [resumeOptionsAck] - explicit acknowledgment of the displayed settings.
       * @returns {Promise<object>} send outcome.
       */
      const dispatchPrompt = async (promptText, payload, attemptRef, resumeOptionsAck = null) => {
        const attempt = attemptRef.current
        const remembered = sameSubmissionAttempt(attempt, promptText, payload) ? attempt : null
        const requestKey = remembered === null ? newSubmissionKey() : remembered.key
        const targetFrom = view => ({
          sessionId: view !== null && typeof view.sessionId === 'string' ? view.sessionId : '',
          directory: view !== null && typeof view.directory === 'string' ? view.directory : '',
          sendFence: view !== null && typeof view.sendFence === 'string' ? view.sendFence : '',
        })
        const usable = target => target.sessionId !== '' && target.directory !== '' && target.sendFence !== ''
        const sameTarget = (left, right) => left.sessionId === right.sessionId && left.directory === right.directory
        const remember = fence => {
          attemptRef.current = {
            key: requestKey,
            text: promptText,
            attachmentKeys: submissionFingerprint(payload),
            fence,
          }
        }
        const bodyFor = target => ({
          requestKey,
          sendFence: target.sendFence,
          text: promptText,
          attachments: payload,
          expectSessionId: target.sessionId,
          expectDirectory: target.directory,
          ...(resumeOptionsAck === null ? {} : { resumeOptionsAck }),
        })
        // A remembered attempt belongs to the fence it was first sent under. A
        // different fence means the conversation was reloaded or re-adopted;
        // sending it again could replay an accepted message, so fail visibly.
        const fenceChanged = { ok: false, error: { code: 'send-uncertain', message: t('error.send-uncertain') } }
        const raceChanged = error => error?.code === 'send-fence-stale' || error?.code === 'session-changed'
        // A later refusal of a remembered attempt never proves the first one
        // was not accepted. Keep the key and, for a fence/session race, show
        // the reconnect wording instead of a definite rejection.
        const refusal = outcome => remembered === null
          ? outcome
          : (raceChanged(outcome.error) ? fenceChanged : { ...outcome, uncertain: true })

        let target
        if (!connected) {
          if (idleSession === null) return { ok: false, error: { code: 'not-connected', message: t('error.not-connected') } }
          if (remembered !== null) {
            // The idle close retains the previous fence and ledger. Try it
            // first: it either answers duplicate/conflict, or proves with a
            // definitive not-connected that this key never landed.
            const idleTarget = targetFrom({ ...idleSession, sendFence: snapshot === null ? null : snapshot.sendFence })
            if (!usable(idleTarget) || remembered.fence !== idleTarget.sendFence) return fenceChanged
            const idleTry = await postAction('/send', bodyFor(idleTarget))
            if (idleTry.ok === true || revokedRef.current) return idleTry
            if (idleTry.error?.code !== 'not-connected') return refusal(idleTry)
          }
          const resumedView = await resumeSessionTarget(idleSession)
          if (resumedView === null || revokedRef.current) return { ok: false, handled: true }
          if (resumedView.resumeOptionsWarning != null) return { ok: false, handled: true }
          target = targetFrom(resumedView)
          if (!sameTarget(target, idleSession)) return { ok: false, error: { code: 'session-changed', message: t('error.session-changed') } }
        } else {
          target = targetFrom(snapshot)
          if (remembered !== null && remembered.fence !== target.sendFence) return fenceChanged
        }
        if (!usable(target)) {
          return { ok: false, error: { code: 'session-changed', message: t('error.session-changed') } }
        }
        remember(target.sendFence)
        const firstTry = await postAction('/send', bodyFor(target))
        if (firstTry.ok === true || revokedRef.current) return firstTry
        if (firstTry.error?.code !== 'not-connected') return refusal(firstTry)
        // Only a definitive not-connected refusal is retried automatically, and
        // it reuses the same request key. The Host only reports not-connected
        // after checking the retained fence ledger, so the key did not land.
        // Polling may have been paused while the host closed an idle CLI.
        const refreshed = await readState()
        if (revokedRef.current || refreshed.ok !== true || !isChatView(refreshed.value)) return firstTry
        advanceStateEpoch()
        setSnapshot(refreshed.value)
        setPollError(null)
        // A read-only history view is not the live conversation; recovering
        // through it would be a cross-view send.
        if (refreshed.value.viewingHistory !== null && refreshed.value.viewingHistory !== undefined) return firstTry
        const recovered = refreshed.value.phase === 'idle' ? normalizeIdleSession(refreshed.value.idleSession) : null
        if (recovered === null) return firstTry
        // Never redirect an old draft into a different conversation.
        if (recovered.sessionId !== target.sessionId || recovered.directory !== target.directory) return firstTry
        const resumedView = await resumeSessionTarget(recovered)
        if (resumedView === null || revokedRef.current) return { ok: false, handled: true }
        if (resumedView.resumeOptionsWarning != null) return { ok: false, handled: true }
        const resumedTarget = targetFrom(resumedView)
        if (!usable(resumedTarget) || !sameTarget(resumedTarget, target)) {
          return { ok: false, error: { code: 'session-changed', message: t('error.session-changed') } }
        }
        remember(resumedTarget.sendFence)
        return postAction('/send', bodyFor(resumedTarget))
      }

      /**
       * Present an ambiguous transport failure as actionable advice rather
       * than a definite rejection. The draft and its key are retained, so a
       * retry cannot send it twice.
       * @param {object | null} error - send failure.
       * @returns {object | null} display failure.
       */
      const visibleSendError = error => error !== null && typeof error === 'object'
        && isAmbiguousSendFailure(error.code)
        ? { code: 'possibly-sent', message: t('error.possibly-sent') }
        : error

      const sendQuestionReply = async (replyText) => {
        if (typeof replyText !== 'string' || replyText.trim() === '' || pending || resumeBusy || historyViewBusy || viewing || pollError !== null) return
        wakeSync()
        setPending(true)
        setFailure(null)
        try {
          const reply = replyText.trim()
          const result = await dispatchPrompt(reply, [], questionAttemptRef)
          settleSubmission(questionAttemptRef, result)
          if (revokedRef.current) return
          if (result.ok === true) {
            if (typeof result.value === 'object' && result.value !== null) {
              advanceStateEpoch()
              setSnapshot(result.value)
            }
            stickRef.current = true
          } else if (result.handled !== true) {
            setFailure(visibleSendError(result.error))
          }
        } finally {
          if (!revokedRef.current) setPending(false)
        }
      }

      const fillQuestionReply = (replyText) => {
        if (typeof replyText !== 'string' || replyText === '' || viewing || historyViewBusy) return
        caretRef.current = replyText.length
        lastCaretRef.current = replyText.length
        setText(replyText)
      }

      const send = async (resumeOptionsAck = null) => {
        if (!canSend || readingRef.current > 0) return
        if (resumeOptionsWarning !== null && resumeOptionsAck !== resumeOptionsWarning.id) return
        wakeSync()
        const payload = attachments.map(attachment => ({
          name: attachment.name,
          mimeType: attachment.mimeType,
          data: attachment.data,
        }))
        const submittedKeys = new Set(attachments.map(attachment => attachment.key))
        setPending(true)
        setFailure(null)
        try {
          const result = await dispatchPrompt(text, payload, promptAttemptRef, resumeOptionsAck)
          settleSubmission(promptAttemptRef, result)
          if (result.ok === true) {
            // Clear the shared draft even if this pane unmounted mid-flight,
            // keeping any newer typing or pasting that overlapped the response.
            setText(current => current === text ? '' : current)
            setAttachments(current => current.filter(attachment => !submittedKeys.has(attachment.key)))
            if (revokedRef.current) return
            if (typeof result.value === 'object' && result.value !== null) {
              advanceStateEpoch()
              setSnapshot(result.value)
            }
            stickRef.current = true
          } else if (result.handled !== true && !revokedRef.current) {
            setFailure(visibleSendError(result.error))
          }
        } finally {
          if (!revokedRef.current) setPending(false)
        }
      }

      /**
       * Move the current draft into the one queue slot.
       *
       * A queued message belongs to the native session, workspace and the
       * agent turn that is streaming now; it is cleared from the composer so
       * the next draft can be written, and only this slot may auto-send.
       * @returns {void}
       */
      const queueDraft = () => {
        if (queued !== null) {
          setFailure(queued.status === 'held'
            ? { code: 'queue-held', message: t('queue.heldFull') }
            : { code: 'queue-full', message: t('queue.full') })
          return
        }
        if (!connected || viewing || historyViewBusy || phase !== 'working') return
        if (pending) {
          setFailure({ code: 'queue-busy', message: t('queue.wait.sending') })
          return
        }
        if (readingFiles > 0) {
          setFailure({ code: 'attach-reading', message: t('attach.reading') })
          return
        }
        // A stale poll or an already-requested cancel means this turn is on its
        // way out; queueing now would only produce an immediate held message.
        if (pollError !== null) {
          setFailure({ code: 'queue-stale', message: t('queue.wait.stale') })
          return
        }
        if (snapshot.cancelRequested === true) {
          setFailure({ code: 'queue-cancelling', message: t('queue.wait.cancelling') })
          return
        }
        if (text.trim() === '' && attachments.length === 0) return
        if (attachments.length > limits.maxAttachments) {
          setFailure({ code: 'attachment-count', message: t('queue.undoOverflow', { max: limits.maxAttachments }) })
          return
        }
        const turn = transcript.find(entry => entry.kind === 'agent' && entry.streaming === true)
        if (turn === undefined || typeof turn.id !== 'string' || turn.id === ''
          || typeof turn.at !== 'number' || typeof snapshot.sessionId !== 'string'
          || snapshot.sessionId === '' || connectedDirectory === null) {
          setFailure({ code: 'queue-turn', message: t('queue.reason.turn') })
          return
        }
        const item = {
          id: draftStore.nextQueueId(),
          text,
          attachments,
          sessionId: snapshot.sessionId,
          directory: connectedDirectory,
          turnId: turn.id,
          turnAt: turn.at,
          requestKey: newSubmissionKey(),
          sendFence: typeof snapshot.sendFence === 'string' ? snapshot.sendFence : '',
          status: 'queued',
          reason: null,
        }
        queueAutoRef.current = null
        draftStore.clearAutoQueue()
        setQueued(item)
        setText('')
        setAttachments([])
        setMenu(null)
        setFailure(null)
      }

      /**
       * Send one queued message, either automatically (with the expected
       * session/turn/time for the Host's atomic check) or explicitly by the
       * user after it was held.
       * @param {object} item - the queue slot being sent.
       * @param {boolean} expected - also require the original turn when auto-sending.
       * @returns {Promise<void>} resolution after the attempt.
       */
      const submitQueued = async (item, expected) => {
        if (revokedRef.current) return
        wakeSync()
        const payload = item.attachments.map(attachment => ({
          name: attachment.name,
          mimeType: attachment.mimeType,
          data: attachment.data,
        }))
        // A restored slot may predate request keys; remember the one this
        // attempt uses so a manual retry after an ambiguous failure reuses it.
        const storedKey = typeof item.requestKey === 'string' && item.requestKey !== '' ? item.requestKey : null
        const wasUncertain = item.status === 'held' && isUncertainQueueReason(item.reason)
        if (expected !== true && storedKey === null && wasUncertain) {
          // A legacy slot that may already have been delivered cannot become a
          // new submission automatically. Undo is the explicit review path.
          setQueued(current => current !== null && current.id === item.id
            ? { ...current, status: 'held', reason: 'possibly-sent' }
            : current)
          setFailure({ code: 'send-uncertain', message: t('error.send-uncertain') })
          return
        }
        let requestKey = storedKey ?? newSubmissionKey()
        // A keyed slot is bound to the fence it was composed under. A legacy
        // keyless slot is a new submission and may use the current fence.
        const storedFence = typeof item.sendFence === 'string' && item.sendFence !== '' ? item.sendFence : null
        let sendFence = storedFence ?? (storedKey === null && snapshot !== null
          && typeof snapshot.sendFence === 'string' ? snapshot.sendFence : '')
        const currentFence = snapshot !== null && typeof snapshot.sendFence === 'string' ? snapshot.sendFence : ''
        const sameConversation = snapshot !== null && typeof snapshot.sessionId === 'string'
          && snapshot.sessionId === item.sessionId && snapshot.directory === item.directory
        if (expected !== true && item.status === 'held' && storedKey !== null) {
          if (wasUncertain) {
            // This message may already be at the agent. A re-established
            // connection makes its fate unknowable, so never rebind it behind
            // the user's back: Undo is the explicit path to a fresh draft.
            if (!sameConversation || sendFence !== currentFence) {
              setQueued(current => current !== null && current.id === item.id
                ? { ...current, status: 'held', reason: 'possibly-sent' }
                : current)
              setFailure({ code: 'send-uncertain', message: t('error.send-uncertain') })
              return
            }
          } else if (sameConversation) {
            // A definite refusal proves nothing was accepted, so an explicit
            // retry may start a fresh attempt on the current fence.
            requestKey = newSubmissionKey()
            sendFence = currentFence
          }
        }
        if (requestKey !== item.requestKey || sendFence !== item.sendFence) {
          setQueued(current => current !== null && current.id === item.id
            ? { ...current, requestKey, sendFence }
            : current)
        }
        const body = { requestKey, sendFence, text: item.text, attachments: payload }
        body.expectSessionId = item.sessionId
        body.expectDirectory = item.directory
        if (expected === true) {
          body.expectTurnId = item.turnId
          body.expectTurnAt = item.turnAt
        } else if (resumeOptionsWarning !== null) {
          body.resumeOptionsAck = resumeOptionsWarning.id
        }
        setPending(true)
        setFailure(null)
        setQueued(current => current !== null && current.id === item.id
          ? { ...current, status: 'sending' }
          : current)
        try {
          const result = await postAction('/send', body)
          if (result.ok === true) {
            setQueued(current => current !== null && current.id === item.id ? null : current)
            queueAutoRef.current = null
            draftStore.clearAutoQueue(item.id)
            if (revokedRef.current) return
            if (typeof result.value === 'object' && result.value !== null) {
              advanceStateEpoch()
              setSnapshot(result.value)
            }
            stickRef.current = true
            return
          }
          // A refusal never retries: the slot becomes an explicit Send/Undo
          // decision so a stale expectation cannot loop into another session.
          setQueued(current => current !== null && current.id === item.id
            ? {
              ...current,
              status: 'held',
              // Once a message may already have been delivered, no failure of
              // this later attempt can prove it was not. Keep the uncertainty
              // so the next click cannot mint a new key and resend it.
              reason: wasUncertain ? 'possibly-sent' : queueFailureReason(result.error?.code),
            }
            : current)
          if (!revokedRef.current) setFailure(visibleSendError(result.error))
        } finally {
          if (!revokedRef.current) setPending(false)
        }
      }

      /**
       * Return the queued message to the composer without losing the draft
       * written after it; duplicate attachment keys are kept once.
       * @returns {void}
       */
      const undoQueued = () => {
        if (queued === null || queued.status === 'sending') return
        const item = queued
        const nextText = mergeQueuedText(item.text, text)
        const nextAttachments = mergeQueuedAttachments(item.attachments, attachments)
        queueAutoRef.current = null
        draftStore.clearAutoQueue(item.id)
        setQueued(null)
        setAttachments(nextAttachments)
        // Attachments are never dropped on undo. If the merge exceeds the
        // message cap, keep them all and explain why Send stays disabled.
        if (nextAttachments.length > limits.maxAttachments) {
          setFailure({
            code: 'attachment-restored-overflow',
            message: t('queue.undoOverflow', { max: limits.maxAttachments }),
          })
        } else {
          setFailure(null)
        }
        if (nextText !== text) {
          setText(nextText)
          caretRef.current = nextText.length
          lastCaretRef.current = nextText.length
        }
      }

      /**
       * Open the inline editor for the queued message.
       *
       * Auto-send pauses while the editor is open, so a turn that finishes
       * mid-edit cannot dispatch the old text behind the user's back.
       * @returns {void}
       */
      const beginQueueEdit = () => {
        if (queued === null || queued.status === 'sending') return
        setQueueEdit({ id: queued.id, text: typeof queued.text === 'string' ? queued.text : '' })
      }

      /**
       * Close the queue editor without touching the slot.
       * @returns {void}
       */
      const cancelQueueEdit = () => {
        setQueueEdit(null)
      }

      /**
       * Replace the queued text with the edited draft, then release the send
       * hold. A blank edit without attachments is refused; Save stays disabled
       * there, and the slot keeps its status (a held message stays held).
       * @returns {void}
       */
      const saveQueueEdit = () => {
        if (queued === null || queueEdit === null || queueEdit.id !== queued.id) {
          setQueueEdit(null)
          return
        }
        const edited = normalizeQueueEdit(queueEdit.text, queued)
        if (edited.ok !== true) return
        if (edited.text !== queued.text) {
          // Editing a definitively refused slot starts a fresh submission.
          // An uncertain slot keeps its key: if the old text was accepted the
          // Host answers conflict instead of prompting twice, and Undo remains
          // the explicit way to review a message with an unknowable fate.
          const uncertain = queued.status === 'held' && isUncertainQueueReason(queued.reason)
          setQueued(current => current !== null && current.id === queued.id
            ? {
              ...current,
              text: edited.text,
              ...(uncertain ? {} : { requestKey: newSubmissionKey() }),
            }
            : current)
        }
        setQueueEdit(null)
      }

      /**
       * Keys inside the queue editor: Enter saves, Shift+Enter inserts a
       * newline, Escape cancels, and an IME composition never finishes an edit.
       * @param {object} event - React keyboard event.
       * @returns {void}
       */
      const onQueueEditKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          cancelQueueEdit()
          return
        }
        if (event.key !== 'Enter' || event.shiftKey || event.altKey) return
        if (event.isComposing === true || event.nativeEvent?.isComposing === true || event.keyCode === 229) return
        event.preventDefault()
        saveQueueEdit()
      }

      /** Whether the composer may read dropped files right now. @returns {boolean} true while connected and idle. */
      const canAcceptFiles = () => connected && !viewing && !historyViewBusy
        && pending === false && readingFiles === 0

      /**
       * Whether one drag event actually carries OS files rather than text.
       * @param {object} event - React drag event.
       * @returns {boolean} true for a file drag.
       */
      const hasDraggedFiles = (event) => {
        const transfer = event.dataTransfer
        if (transfer === null || transfer === undefined) return false
        const types = transfer.types
        if (types === null || types === undefined) return false
        return Array.from(types).includes('Files')
      }

      /**
       * Show the drop target while a file drag is over the composer.
       * @param {object} event - React drag event.
       * @returns {void}
       */
      const onComposerDragEnter = (event) => {
        if (!hasDraggedFiles(event)) return
        event.preventDefault()
        if (!canAcceptFiles()) return
        dragDepthRef.current += 1
        setDragging(true)
      }

      /**
       * Keep the browser from navigating and advertise a copy drop.
       * @param {object} event - React drag event.
       * @returns {void}
       */
      const onComposerDragOver = (event) => {
        if (!hasDraggedFiles(event)) return
        event.preventDefault()
        event.stopPropagation()
        if (event.dataTransfer === null || event.dataTransfer === undefined) return
        event.dataTransfer.dropEffect = canAcceptFiles() ? 'copy' : 'none'
      }

      /**
       * Hide the drop target when the pointer leaves every composer child.
       * @param {object} event - React drag event.
       * @returns {void}
       */
      const onComposerDragLeave = () => {
        if (!dragging && dragDepthRef.current === 0) return
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
        if (dragDepthRef.current === 0) setDragging(false)
      }

      /**
       * Read dropped files through the same size/count/capability checks as
       * the picker and paste paths.
       * @param {object} event - React drag event.
       * @returns {void}
       */
      const onComposerDrop = (event) => {
        const transfer = event.dataTransfer
        const files = transfer === null || transfer === undefined
          || transfer.files === null || transfer.files === undefined
          ? []
          : Array.from(transfer.files)
        // A file drop is always cancelled so the browser never navigates to
        // the dropped file, even when this page cannot accept attachments.
        // A pure text drag keeps the browser's normal behaviour.
        if (files.length === 0 && !hasDraggedFiles(event)) return
        event.preventDefault()
        event.stopPropagation()
        dragDepthRef.current = 0
        setDragging(false)
        if (files.length === 0) return
        if (!canAcceptFiles()) {
          setFailure({
            code: !connected
              ? 'not-connected'
              : pending || readingFiles > 0 ? 'attachment-busy' : 'attachment-unavailable',
            message: attachReason === null ? t('attach.reason.busy') : attachReason,
          })
          return
        }
        if (attachReason !== null) {
          const code = attachSupported !== true
            ? 'attachment-image-unsupported'
            : attachments.length >= limits.maxAttachments ? 'attachment-count' : 'attachment-unavailable'
          setFailure({ code, message: attachReason })
          return
        }
        void queueFiles(files)
      }

      /**
       * Cancel file-drop navigation outside the composer as well. The card
       * keeps its own richer target; everywhere else explains where to drop.
       * @param {object} event - React drag event.
       * @returns {void}
       */
      const onPageDragOver = (event) => {
        if (!hasDraggedFiles(event)) return
        event.preventDefault()
        if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
          // Only the card advertises a copy drop; everywhere else the cursor
          // must show that the file will not be attached here.
          event.dataTransfer.dropEffect = 'none'
        }
      }

      /**
       * Prevent the browser from opening a file dropped outside the composer.
       * @param {object} event - React drag event.
       * @returns {void}
       */
      const onPageDrop = (event) => {
        const transfer = event.dataTransfer
        const files = transfer === null || transfer === undefined
          || transfer.files === null || transfer.files === undefined
          ? []
          : Array.from(transfer.files)
        if (files.length === 0 && !hasDraggedFiles(event)) return
        event.preventDefault()
        dragDepthRef.current = 0
        setDragging(false)
        if (files.length === 0) return
        if (!canAcceptFiles() && attachReason !== null) {
          setFailure({
            code: pending || readingFiles > 0 ? 'attachment-busy' : 'attachment-unavailable',
            message: attachReason,
          })
          return
        }
        setFailure({ code: 'drop-outside', message: t('drop.outside') })
      }

      /**
       * Composer keys navigate an open slash menu or submit the draft.
       * @param {object} event - React keyboard event.
       * @returns {void}
       */
      const onComposerKeyDown = (event) => {
        if (isComposingKey(event)) return
        if (viewing || historyViewBusy) return
        if (menu !== null) {
          if (composerMenu) onMenuKeyDown(event)
          return
        }
        if (event.key !== 'Enter' || event.shiftKey) return
        event.preventDefault()
        if (event.repeat) return
        if (working) {
          queueDraft()
          return
        }
        if (canSend) void send()
      }

      const onComposerChange = (event) => {
        const { value, selectionStart, selectionEnd } = event.currentTarget
        setText(value)
        if (!composerMenu) {
          // Use the actual text edit, not a keydown, so software keyboards
          // without a physical slash key event can open the same suggestions.
          const at = selectionEnd - 1
          if (menu === null && connected && !viewing && !historyViewBusy
            && !event.nativeEvent?.isComposing && selectionStart === selectionEnd && at >= 0
            && (at === 0 || text.charAt(at - 1) === '\n')
            && value === `${text.slice(0, at)}/${text.slice(at)}`) {
            lastCaretRef.current = selectionEnd
            openMenu('composer', at, selectionEnd)
          }
          return
        }
        const { anchor, tokenEnd } = menu
        // Keep the unchanged draft on either side of the token. A space,
        // deletion of the slash, or an edit outside the token ends completion.
        const end = value.length - (text.length - tokenEnd)
        const token = value.slice(anchor, end)
        if (selectionStart !== selectionEnd || selectionEnd < anchor + 1 || selectionEnd > end
          || !/^\/[^\s]*$/.test(token) || value.slice(0, anchor) !== text.slice(0, anchor)
          || value.slice(end) !== text.slice(tokenEnd)) {
          closeMenu(false)
          return
        }
        returnCaretRef.current = selectionEnd
        setMenu({ ...menu, query: token.slice(1), tokenEnd: end, active: 0 })
      }

      // Deferred config switches belong to one live session and workspace.
      // Clear them if the session disconnects or switches elsewhere once a
      // snapshot is loaded (never while snapshot === null during reload).
      useEffect(() => {
        if (snapshot === null || draftState.pendingConfigs === null) return
        if (!connected || currentSessionId === '' || currentDirectory === ''
          || draftState.pendingConfigs.sessionId !== currentSessionId
          || draftState.pendingConfigs.directory !== currentDirectory) {
          draftStore.clearAllPendingConfigs()
        }
      }, [snapshot === null, connected, currentSessionId, currentDirectory, draftState.pendingConfigs])

      // Apply deferred model / thinking-level / mode switches automatically as
      // soon as the active turn or permission prompt settles and the Host can
      // accept POST /config-option, one option at a time in dependency order.
      useEffect(() => {
        if (!visible || !canConfigure || viewing || historyViewBusy || pollError !== null) return
        if (!hasPendingConfigs || configFlushRef.current) return
        const { staleIds, target } = pickNextPendingConfig(sessionPendingConfigs, configOptions)
        if (staleIds.length > 0) draftStore.clearPendingConfigs(staleIds)
        if (target === null) return
        const { option, value } = target
        if (!draftStore.claimConfigFlush(option.id)) return
        configFlushRef.current = true
        void changeConfig(option, value).finally(() => {
          draftStore.releaseConfigFlush(option.id)
          configFlushRef.current = false
        })
      }, [
        visible, canConfigure, viewing, historyViewBusy, pollError,
        hasPendingConfigs, sessionPendingConfigs, configOptions,
      ])

      // The queue is one slot bound to one turn. Re-evaluate it from every
      // fresh snapshot; only a normal end_turn of that exact, newest turn may
      // auto-send, and any other outcome becomes a visible held message.
      useEffect(() => {
        if (!visible || queued === null || queued.status !== 'queued') return
        if (snapshot === null) return
        if (hasPendingConfigs) return
        // The queue editor pins the slot: a turn finishing mid-edit must not
        // dispatch the text the user is replacing.
        if (queueEdit !== null) return
        if (queueAutoRef.current === queued.id) return
        if (draftStore.getAutoQueueId() === queued.id) return
        const decision = queueAutoDecision({
          queued,
          phase,
          sessionId: snapshot === null || typeof snapshot.sessionId !== 'string' ? '' : snapshot.sessionId,
          directory: connectedDirectory === null ? '' : connectedDirectory,
          transcript,
          pending,
          permission: permissionWaiting,
          elicitation: elicitationWaiting,
          pollError: pollError !== null,
          viewing,
          historyViewBusy,
        })
        if (decision.action === 'hold') {
          setQueued(current => current !== null && current.id === queued.id
            ? { ...current, status: 'held', reason: decision.reason }
            : current)
          return
        }
        if (decision.action !== 'send') return
        if (!draftStore.claimAutoQueue(queued.id)) return
        queueAutoRef.current = queued.id
        void submitQueued(queued, true)
      }, [visible, queued, snapshot, hasPendingConfigs, pending, permissionWaiting, elicitationWaiting, pollError, viewing, historyViewBusy, connectedDirectory, transcript, phase, queueEdit])

      // A sent, undone or replaced slot retires its editor; a stale draft must
      // never be saved into a different message.
      useEffect(() => {
        if (queueEdit === null) return
        if (queued !== null && queued.id === queueEdit.id && queued.status !== 'sending') return
        setQueueEdit(null)
      }, [queued, queueEdit])

      // Focus the queue editor when it opens and put the caret after the text;
      // when it closes, return focus to the Edit button it replaced. Keyed by
      // id so typing does not re-run this and move the caret.
      useLayoutEffect(() => {
        if (queueEditId === null) {
          if (queueEditWasOpenRef.current) {
            queueEditWasOpenRef.current = false
            queueEditTriggerRef.current?.focus()
          }
          return
        }
        queueEditWasOpenRef.current = true
        const field = queueEditRef.current
        if (field === null || typeof field.focus !== 'function') return
        if (document.activeElement !== field) field.focus()
        const end = field.value.length
        try {
          field.setSelectionRange(end, end)
        } catch {
          // Not a text control; focus alone is enough.
        }
      }, [queueEditId])

      // A session change or a read-only history view retires the drop target.
      useEffect(() => {
        if (connected && !viewing && !historyViewBusy) return
        dragDepthRef.current = 0
        setDragging(false)
      }, [connected, viewing, historyViewBusy])

      // Cancel, blur or a drop anywhere ends the drag; some browsers send a
      // dragleave with an empty type list, so the depth counter alone is not
      // enough to keep the hint from sticking.
      useEffect(() => {
        const reset = () => {
          dragDepthRef.current = 0
          setDragging(false)
        }
        const onVisibility = () => {
          if (document.visibilityState === 'hidden') reset()
        }
        window.addEventListener('dragend', reset)
        window.addEventListener('drop', reset, true)
        window.addEventListener('blur', reset)
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          window.removeEventListener('dragend', reset)
          window.removeEventListener('drop', reset, true)
          window.removeEventListener('blur', reset)
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [])

      const hasDraft = text.trim() !== '' || attachments.length > 0
      const withinAttachmentLimit = attachments.length <= limits.maxAttachments
      const cancelRequested = snapshot !== null && snapshot.cancelRequested === true
      const canSendIdle = viewing === false && historyViewBusy === false && pending === false
        && resumeBusy === false && readingFiles === 0
        && idleResumable && pollError === null && withinAttachmentLimit && hasDraft
      const canSend = viewing === false && historyViewBusy === false && pending === false
        && resumeBusy === false && readingFiles === 0 && phase === 'ready'
        && !permissionWaiting && pollError === null && !elicitationWaiting && withinAttachmentLimit && hasDraft
        || canSendIdle
      const canQueue = connected && viewing === false && historyViewBusy === false && pending === false
        && readingFiles === 0 && phase === 'working' && pollError === null && cancelRequested === false
        && withinAttachmentLimit && hasDraft && queued === null
      // A held draft belongs to its original session/workspace. After a switch
      // only Undo is offered, so an old message cannot leak into a new session.
      const queuedSessionMatches = queued === null || (snapshot !== null
        && typeof snapshot.sessionId === 'string'
        && snapshot.sessionId === queued.sessionId
        && connectedDirectory === queued.directory)
      const canSendQueued = connected && viewing === false && historyViewBusy === false
        && pending === false && readingFiles === 0
        && phase === 'ready' && !permissionWaiting && pollError === null && !elicitationWaiting && queuedSessionMatches
      const queueButtonTitle = canQueue
        ? t('queue.action')
        : queued !== null
          ? t(queued.status === 'held' ? 'queue.heldFull' : 'queue.full')
          : pending
            ? t('queue.wait.sending')
            : readingFiles > 0
              ? t('attach.reading')
              : pollError !== null
                ? t('queue.wait.stale')
                : cancelRequested
                  ? t('queue.wait.cancelling')
                  : !withinAttachmentLimit
                    ? t('queue.wait.limit', { max: limits.maxAttachments })
                    : t('queue.wait')
      const composerHint = stale
        ? t('status.stale')
        : connecting
            ? t('status.connecting')
            : idleResumable
              ? t('status.suspended')
              : ''
      const queueEditing = queued !== null && queueEdit !== null && queueEdit.id === queued.id
      const queueEditValue = queueEditing ? normalizeQueueEdit(queueEdit.text, queued) : null
      const queueEditReady = queueEditValue !== null && queueEditValue.ok === true
      const queueEditorId = `${viewId}-queue-editor`
      const queueLabel = queued === null
        ? ''
        : queueEditing
          ? t('queue.editing')
          : queued.status === 'sending'
            ? t('queue.sending')
            : queued.status === 'held'
              ? t('queue.held', { reason: t(queueReasonKey(queued.reason)) })
              : t('queue.queued')
      const queuePreview = queuePreviewText(queued, t('queue.attachmentsOnly'))
      const queueAttachments = queued === null || !Array.isArray(queued.attachments) ? 0 : queued.attachments.length
      const lockedPath = connectedDirectory !== null
        ? connectedDirectory
        : (idleResumable ? idleSession.directory : selectedDirectory)
      const showLockedDirectory = (connected || connecting || idleResumable) && lockedPath !== ''
      // Secondary header actions live in one menu instead of a row of buttons:
      // the saved-history page (offline only), the terminal handoff and ending
      // the session. Each keeps the exact disabled rule its button had.
      const moreItems = [
        ...(connected || connecting || viewing || selectedDirectory === '' ? [] : [{
          key: 'history',
          icon: HistoryIcon,
          label: t('history.local.open'),
          disabled: pending || resumeBusy || historyViewBusy,
          onClick: () => { closeMoreMenu(false); toggleLocalHistory() },
        }]),
        ...(connected && forkSupported ? [{
          key: 'fork',
          icon: ForkIcon,
          label: t('fork.action'),
          disabled: !forkAvailable || pending,
          title: forkMultiRoot
            ? t('fork.multiRootUnavailable')
            : (forkAvailable ? t('fork.action') : t('fork.unavailable')),
          onClick: () => { closeMoreMenu(false); setHandoffConfirm(false); setForkConfirm(true) },
        }] : []),
        ...(connected ? [{
          key: 'handoff',
          icon: TerminalIcon,
          label: t('handoff.action'),
          disabled: !handoffAvailable || pending,
          title: handoffAvailable ? t('handoff.action') : t('handoff.unavailable'),
          onClick: () => { closeMoreMenu(false); setHandoffConfirm(true) },
        }] : []),
        ...(connected || connecting ? [{
          key: 'disconnect',
          icon: PowerIcon,
          label: t('action.disconnect'),
          tone: 'danger',
          disabled: pending,
          onClick: () => {
            closeMoreMenu(false)
            void run(() => postAction('/disconnect', {}), () => { setResumed(null) })
          },
        }] : []),
      ]
      if (moreItems.length > 0 && openPluginSettings !== null
        && canOpenPluginSettings !== null && canOpenPluginSettings()) {
        moreItems.push({
          key: 'plugin-settings',
          icon: SettingsIcon,
          label: t('settings.openFromChat'),
          title: t('settings.openFromChat'),
          onClick: () => {
            closeMoreMenu(false)
            openPluginSettings()
          },
        })
      }
      const renderConfigPicker = (origin, option, name, queued, ref, reasonId) => {
        if (option === null) return null
        const category = t(origin === 'model' ? 'config.model' : 'config.thought_level')
        const label = name ? `${category}: ${name}` : category
        const reason = pickerReason(queued)
        const open = menuOrigin === origin
        return h(React.Fragment, null,
          reason === '' ? null : h('span', { id: reasonId, className: 'dsh-agchat-sr' }, reason),
          h('button', {
            ref,
            type: 'button',
            className: 'dsh-agchat-model',
            'data-picker': origin,
            'data-open': open || undefined,
            'data-pending': queued || undefined,
            disabled: !connected || viewing || historyViewBusy,
            title: reason === '' ? label : `${label} · ${reason}`,
            'aria-label': label,
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-controls': open ? MENU_ID : undefined,
            'aria-describedby': reason === '' ? undefined : reasonId,
            onClick: () => {
              if (open) closeMenu(true)
              else openConfigPicker(origin, option)
            },
          },
          h('span', { className: 'dsh-agchat-model-label' }, name || category),
          queued ? h('span', { className: 'dsh-agchat-pending-tag', 'aria-hidden': 'true' }, t('menu.pendingTag')) : null,
          h('span', { className: 'dsh-agchat-model-chevron', 'data-open': open || undefined, 'aria-hidden': 'true' },
            h(ChevronDownIcon, { size: 12 }))))
      }

      const renderHistoryActions = () => {
        const isLive = connected || connecting
        const continueHint = !viewingHistory.canResume ? 'history.continueUnavailable' : 'history.otherClient'
        const continueDisabled = !viewingHistory.canResume || historyViewBusy || pending || resumeBusy
        const noteId = `${viewId}-history-continue-note`
        const liveProjectName = directoryOptions.find(option => option.path === connectedDirectory)?.name
          || baseName(connectedDirectory ?? '') || connectedDirectory || t('project.label')
        const cancelContinueConfirm = () => {
          restoreContinueFocusRef.current = true
          setResumeConfirm(false)
        }
        if (isLive && resumeConfirm && viewingHistory.canResume) {
          return h('div', {
            className: 'dsh-agchat-viewing',
            role: 'group',
            'aria-label': t('history.continueView'),
          },
          h('span', { className: 'dsh-agchat-history-action-note' },
            t('history.continueReplaces', { current: liveProjectName }), ' ', t('history.otherClient')),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-button',
            disabled: resumeBusy || historyViewBusy,
            onClick: cancelContinueConfirm,
          }, t('session.menu.keepCurrent')),
          h('button', {
            ref: resumeConfirmRef,
            type: 'button',
            className: 'dsh-agchat-button',
            'data-variant': 'primary',
            'aria-disabled': continueDisabled || undefined,
            'aria-busy': resumeBusy || undefined,
            onClick: () => { if (!continueDisabled) void resumeViewedHistory(true) },
          }, resumeBusy ? t('history.resuming') : t('history.confirmContinue')))
        }
        return h('div', { className: 'dsh-agchat-viewing' },
          h('button', {
            ref: viewingCloseRef,
            type: 'button',
            className: 'dsh-agchat-button',
            'aria-disabled': historyViewBusy || resumeBusy || undefined,
            'aria-busy': historyViewBusy || undefined,
            onClick: () => { void closeViewedHistory(true) },
          }, t('history.closeView')),
          h('button', {
            ref: viewingContinueRef,
            type: 'button',
            className: 'dsh-agchat-button',
            'data-variant': 'primary',
            title: t(continueHint),
            'aria-describedby': noteId,
            'aria-disabled': continueDisabled || undefined,
            'aria-busy': resumeBusy || undefined,
            onClick: () => {
              if (continueDisabled) return
              if (isLive) setResumeConfirm(true)
              else void resumeViewedHistory(false)
            },
          }, resumeBusy ? t('history.resuming') : t('history.continueView')),
          h('span', {
            id: noteId,
            className: 'dsh-agchat-history-action-note',
          }, t(continueHint)))
      }

      const renderFailure = () => failure === null
        || (failure.code === 'resume-options-changed' && resumeOptionsWarning !== null)
        || (!viewing && failure.code === 'auth-required' && agentError?.code === 'auth-required')
        ? null
        : h('div', { className: 'dsh-agchat-banner', role: 'alert' },
          h('span', null, linkifyText(errorText(t, failure))),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-button',
            onClick: () => setFailure(null),
          }, t('action.dismiss')))

      const renderHistoryPreview = () => h('div', { className: 'dsh-agchat-session-preview' },
        h('div', {
          className: 'dsh-agchat-scroll',
          ref: historyPreviewScrollRef,
          tabIndex: 0,
          role: 'region',
          'aria-label': t('history.viewing'),
          onScroll: (event) => {
            if (event.target !== event.currentTarget) return
            const region = event.currentTarget
            historyPreviewStickRef.current = region.scrollHeight - region.scrollTop - region.clientHeight <= 12
          },
        }, transcript.length === 0
          ? h('div', { className: 'dsh-agchat-empty' }, h('p', null, t('history.viewingEmpty')))
          : transcript.map(entry => h(TranscriptEntry, { key: entry.id, entry, t, markdown, onRevealActivity: revealTranscriptNode }))),
        h('div', { className: 'dsh-agchat-session-preview-footer' },
          renderFailure(),
          renderHistoryActions()))

      const showStartCard = snapshot !== null && ((viewing && sessionMenuAnchor === 'composer')
        || (!connected && !connecting && !idleResumable && !viewing))
      const statusTextVisible = initialLoading || connecting || statusState === 'error' || statusState === 'stale' || statusState === 'suspended'
      const agentTitle = snapshot !== null && snapshot.agent !== null && snapshot.agent !== undefined
        ? `${snapshot.agent.title === null || snapshot.agent.title === undefined ? snapshot.agent.name : snapshot.agent.title}${snapshot.agent.version === null || snapshot.agent.version === undefined ? '' : ` · ${snapshot.agent.version}`}`
        : t('panel')

      /**
       * Render the disconnected composer: the project picker and the one
       * primary action share a row, replacing a disabled textarea and a
       * toolbar that could do nothing.
       * @returns {object} the start row.
       */
       const selectedProjectName = directoryOptions.find(option => option.path === selectedDirectory)?.name
         ?? (selectedDirectory === '' ? t('project.label') : (baseName(selectedDirectory) || selectedDirectory))
       const renderAdditionalWorkspaces = (primary, disabled) => {
          const options = registeredAdditional.filter(project => project.path !== primary)
          const choices = additionalFor(primary)
          if (options.length === 0) return null
          return h('details', { className: 'dsh-agchat-additional-workspaces' },
            h('summary', null, t('project.additional'), choices.length > 0 ? ` · ${choices.length}` : null),
            h('div', null, t('project.additionalHelp')),
            h('div', { className: 'dsh-agchat-additional-list' },
              options.map(project => h('label', { key: project.path },
                h('input', {
                  type: 'checkbox', checked: choices.includes(project.path),
                  disabled: disabled || (choices.length >= 8 && !choices.includes(project.path)),
                  onChange: event => {
                    const checked = event.currentTarget.checked
                    setAdditionalChoices(previous => {
                      const current = additionalFor(primary, previous)
                      const next = checked ? [...new Set([...current, project.path])].slice(0, 8)
                        : current.filter(path => path !== project.path)
                      const updated = new Map(previous)
                      if (next.length === 0) updated.delete(primary)
                      else updated.set(primary, next)
                      return updated
                    })
                  },
                }), h('span', null, project.name, ' · ', h('code', null, project.path))))))
        }
        const additionalCountLabel = chosenAdditional.length === 0 ? '' : chosenAdditional.length === 1
          ? t('project.additionalOne') : t('project.additionalCount', { count: chosenAdditional.length })
        const projectPickerLabel = t(registeredAdditional.some(project => project.path !== selectedDirectory)
          ? 'project.chooseWithAdditional' : 'project.choose')
        const renderStartCard = () => h('div', { className: 'dsh-agchat-start' },
        directoryOptions.length === 0 && registeredAdditional.length === 0
          ? null
          : h('button', {
            ref: composerTriggerRef,
            type: 'button',
            className: 'dsh-agchat-start-project',
            disabled: viewing || pending || resumeBusy || historyViewBusy,
            title: projectPickerLabel,
            'aria-label': `${projectPickerLabel}: ${selectedProjectName}${additionalCountLabel === '' ? '' : ` · ${additionalCountLabel}`}`,
            'aria-haspopup': 'dialog',
            'aria-expanded': sessionMenuOpen && sessionMenuAnchor === 'composer',
            'aria-controls': sessionMenuOpen && sessionMenuAnchor === 'composer' ? SESSION_MENU_ID : undefined,
            onClick: () => toggleSessionMenu('composer'),
          },
          h(FolderIcon, { size: 14 }),
          h('span', { className: 'dsh-agchat-start-project-label' }, selectedProjectName),
          additionalCountLabel === '' ? null : h('span', { 'aria-hidden': 'true', title: additionalCountLabel }, `+${chosenAdditional.length}`),
          h(ChevronDownIcon, { size: 12 })),
        h('span', { className: 'dsh-agchat-spacer' }),
        h('button', {
          type: 'button',
          className: 'dsh-agchat-button dsh-agchat-start-button',
          'data-variant': 'primary',
          disabled: viewing || pending || resumeBusy || historyViewBusy,
          onClick: () => {
            // Starting a new session replaces any open history list; the
            // draft and attachments stay in the composer.
            localHistoryTokenRef.current += 1
            historyReturnScrollRef.current = null
            setLocalHistory(null)
            setResumed(null)
            void run(
               () => postAction('/connect', {
                 ...(selectedDirectory === '' ? {} : { directory: selectedDirectory }),
                 ...(chosenAdditional.length === 0 ? {} : { additionalDirectories: chosenAdditional }),
               }),
               () => { stickRef.current = true; setAdditionalChoices(new Map()) },
            )
          },
         }, t('action.connect')))

      /**
       * Render the queued chip's action buttons: Save/Cancel while the inline
       * editor is open, otherwise Edit plus Send (held only) and Undo.
       * @returns {Array<object | null>} React children.
       */
      const renderQueueActions = () => {
        if (queued === null) return []
        if (queueEditing) {
          return [
            h('button', {
              key: 'save',
              type: 'button',
              className: 'dsh-agchat-button dsh-agchat-queued-save',
              title: t('queue.save'),
              disabled: !queueEditReady,
              onClick: saveQueueEdit,
            }, t('queue.save')),
            h('button', {
              key: 'cancel',
              type: 'button',
              className: 'dsh-agchat-button dsh-agchat-queued-cancel',
              title: t('queue.cancelEdit'),
              onClick: cancelQueueEdit,
            }, t('queue.cancelEdit')),
          ]
        }
        return [
          h('button', {
            key: 'edit',
            ref: queueEditTriggerRef,
            type: 'button',
            className: 'dsh-agchat-button dsh-agchat-queued-edit',
            title: t('queue.edit'),
            'aria-label': t('queue.edit'),
            disabled: queued.status === 'sending',
            onClick: beginQueueEdit,
          }, t('queue.editAction')),
          queued.status === 'held' && canSendQueued
            ? h('button', {
              key: 'send',
              type: 'button',
               className: 'dsh-agchat-button dsh-agchat-queued-send',
               'aria-describedby': resumeOptionsWarning === null ? undefined : `${viewId}-resume-options`,
               onClick: () => void submitQueued(queued, false),
             }, t(resumeOptionsWarning === null ? 'queue.send' : 'resumeOptions.send'))
            : null,
          h('button', {
            key: 'undo',
            type: 'button',
            className: 'dsh-agchat-button dsh-agchat-queued-undo',
            disabled: queued.status === 'sending',
            onClick: undoQueued,
          }, t('queue.undo')),
        ]
      }

      return h('div', {
        className: 'dsh-agchat',
        ref: pageRef,
        'data-surface': inRightSidebar ? 'right' : undefined,
        'data-viewing': viewing ? 'true' : undefined,
        onDragOver: onPageDragOver,
        onDrop: onPageDrop,
      },
        h('style', { 'data-dsh-plugin': 'antigravity-chat' }, STYLE),
        h('div', { className: 'dsh-agchat-header' },
          h('div', { className: 'dsh-agchat-statusbar' },
          h('div', { className: 'dsh-agchat-statusbar-inner' },
          // One mark serves as both the status indicator and runtime trigger.
          h('button', {
            ref: diagTriggerRef,
            type: 'button',
            className: 'dsh-agchat-status dsh-agchat-diag-trigger',
            'data-state': statusState,
            'data-open': diagOpen ? 'true' : undefined,
            'aria-haspopup': 'dialog',
            'aria-expanded': diagOpen,
            'aria-controls': diagOpen ? DIAG_ID : undefined,
             title: `${statusLabel} · ${t('diag.open')}`,
             'aria-label': `${statusLabel} · ${t('diag.open')}`,
             disabled: viewing || historyViewBusy,
            onClick: toggleDiagnostics,
          },
          h(PanelIcon, { size: 15 }),
          statusTextVisible ? h('span', { className: 'dsh-agchat-status-label' }, statusLabel) : null),
          h('div', { className: 'dsh-agchat-heading' },
            h('div', { className: 'dsh-agchat-title', title: agentTitle }, t('panel')),
            showLockedDirectory
              ? h('div', { className: 'dsh-agchat-sub', title: lockedPath },
                h(LockIcon, { size: 11 }),
                 baseName(lockedPath) || lockedPath,
                 liveAdditionalCount > 0 ? ` · ${t('project.additionalCount', { count: liveAdditionalCount })}` : null)
               : liveAdditionalCount > 0 ? h('div', { className: 'dsh-agchat-sub' }, t('project.additionalCount', { count: liveAdditionalCount })) : null),
          renderDiagnostics(),
          syncPaused
            ? h('button', {
              type: 'button',
              className: 'dsh-agchat-iconbtn dsh-agchat-sync-paused',
              title: t('sync.resume'),
              'aria-label': t('sync.resume'),
              onClick: resumeSync,
            }, h(RefreshIcon, { size: 16 }))
            : null,
          h('span', { className: 'dsh-agchat-spacer' }),
          titleChip === null
            ? null
            : h('button', {
              ref: sessionTriggerRef,
              type: 'button',
              className: 'dsh-agchat-chip dsh-agchat-chip-title',
              'data-open': sessionMenuOpen && sessionMenuAnchor === 'header' ? 'true' : undefined,
              'aria-haspopup': 'dialog',
              'aria-expanded': sessionMenuOpen && sessionMenuAnchor === 'header',
               'aria-controls': sessionMenuOpen && sessionMenuAnchor === 'header' ? SESSION_MENU_ID : undefined,
               title: titleChip.title,
               'aria-label': `${titleChip.text} · ${t('session.menu.open')}`,
               disabled: viewing || historyViewBusy,
              onClick: () => toggleSessionMenu('header'),
            },
            h('span', { className: 'dsh-agchat-chip-label' }, titleChip.text),
            h(ChevronDownIcon, { size: 12 })),
          sessionMenuAnchor === 'header' ? renderSessionMenu() : null,
          moreItems.length === 0
            ? null
            : h('button', {
              ref: (element) => { moreTriggerRef.current = element; handoffActionRef.current = element },
              type: 'button',
              className: 'dsh-agchat-iconbtn dsh-agchat-more-trigger',
              'data-open': moreOpen ? 'true' : undefined,
              title: t('more.open'),
              'aria-label': t('more.open'),
              'aria-haspopup': 'menu',
              'aria-expanded': moreOpen,
              'aria-controls': moreOpen ? MORE_MENU_ID : undefined,
              disabled: viewing || historyViewBusy,
              onClick: toggleMoreMenu,
            }, h(MoreIcon, { size: 16 })),
          renderMoreMenu(),
          onClose === null
            ? null
            : h('button', {
              type: 'button',
              className: 'dsh-agchat-iconbtn dsh-agchat-back',
              title: t('action.close'),
              'aria-label': t('action.close'),
              onClick: () => onClose(),
            }, h(CloseIcon, { size: 16 })),
          h('span', { className: 'dsh-agchat-sr', role: 'status', 'aria-live': 'polite' }, statusLabel)))),
        h('div', { className: 'dsh-agchat-reading-pane', 'data-turns': !viewing && turns.length > 0 && localHistory === null ? 'true' : undefined },
        h('div', {
          className: 'dsh-agchat-scroll',
          ref: scrollRef,
           tabIndex: viewing ? -1 : 0,
           'aria-hidden': viewing || undefined,
          role: 'region',
          'aria-label': t('scroll.transcript'),
          onScroll: handleTranscriptScroll,
        },
         viewing ? null : h(React.Fragment, null,
         renderLocalHistory(),
        agentError === null && pollError === null
          ? null
          : h('div', { className: 'dsh-agchat-alerts' },
            agentError === null
              ? null
              : h('div', { className: 'dsh-agchat-banner', role: 'alert' },
                h('span', { className: 'dsh-agchat-banner-text' },
                  h('span', null, errorText(t, agentError)),
                  agentError.message === '' || agentError.code === 'auth-required'
                    ? null
                    : h('span', { className: 'dsh-agchat-error-detail' }, linkifyText(agentError.message)))),
            pollError === null
              ? null
              : h('div', { className: 'dsh-agchat-banner', role: 'alert' },
                h('span', null, errorText(t, pollError)))),
        resumed !== null && connected && transcript.length === 0
          ? h('div', { className: 'dsh-agchat-resumed', role: 'status' }, t('resumed.note'))
          : null,
        localHistory !== null
          ? null
          : initialLoading
            ? h('div', { className: 'dsh-agchat-empty' },
            h('div', { className: 'dsh-agchat-empty-badge', 'aria-hidden': 'true' }, h(PanelIcon, { size: 28 })),
            h('p', { role: 'status' }, t('empty.loading')))
          : transcript.length > 0
            ? (() => {
              const lastEntryIndex = transcript.length - 1
              return transcript.map((entry, entryIndex) => {
                const canDetectQuestion = !viewing
                  && connected
                  && phase === 'ready'
                  && !permissionWaiting
                  && !elicitationWaiting
                  && entryIndex === lastEntryIndex
                  && entry.kind === 'agent'
                  && entry.streaming !== true
                  && entry.stopReason !== 'cancelled'
                  && !entry.error
                  && dismissedQuestions[entry.id] !== true
                const questionOptions = canDetectQuestion ? extractQuestionOptions(entry.text) : null
                return h(TranscriptEntry, {
                  key: entry.id, entry, anchorId: entry.kind === 'user' ? turnAnchorId(entry.id) : undefined, t, markdown,
                  suspendedNotice: idleResumable && entryIndex === lastEntryIndex,
                  suppressError: entry.error === 'session-unavailable'
                    && transcript[entryIndex + 1]?.kind === 'notice'
                    && transcript[entryIndex + 1]?.text === 'session-unavailable',
                   elapsed: entry.streaming ? workingElapsedMs : null,
                   waiting: !viewing && (permission?.turnId === entry.id || elicitation?.turnId === entry.id),
                   approvalTool: !viewing && permission?.turnId === entry.id ? permission?.toolCall : null,
                   onRevealActivity: revealTranscriptNode,
                   questionOptions,
                  questionDisabled: pending || stale || resumeBusy || historyViewBusy,
                  onAnswerQuestion: (replyText) => void sendQuestionReply(replyText),
                  onFillQuestion: (replyText) => fillQuestionReply(replyText),
                  onDismissQuestion: () => setDismissedQuestions(current => ({ ...current, [entry.id]: true })),
                  onOpenRuntime: openRuntime,
                  onPreviewImage: (image, index) => {
                    if (image === null || typeof image !== 'object'
                      || typeof image.mimeType !== 'string' || typeof image.data !== 'string') return
                    openPreviewImage({
                      name: t('attach.answerImage', { index: index + 1 }),
                      src: `data:${image.mimeType};base64,${image.data}`,
                    })
                  },
                })
              })
            })()
             : connected
              ? (resumed === null
                ? h('div', { className: 'dsh-agchat-empty' },
                  h('div', { className: 'dsh-agchat-empty-badge', 'aria-hidden': 'true' }, h(PanelIcon, { size: 28 })),
                  h('h2', null, t('empty.greeting')))
                : null)
              : connecting
                ? h('div', { className: 'dsh-agchat-empty' },
                  h('div', { className: 'dsh-agchat-empty-badge', 'aria-hidden': 'true' }, h(PanelIcon, { size: 28 })),
                  h('p', { role: 'status' }, t('empty.connecting')))
                : startupFailed || agentError !== null || !showOnboarding
                  ? null
                  : h('div', { className: 'dsh-agchat-empty' },
                    h('div', { className: 'dsh-agchat-empty-badge dsh-agchat-welcome-logo', 'aria-hidden': 'true' }, h(ColorPanelIcon, { size: inRightSidebar ? 28 : 32 })),
                    h('h2', null, t('panel')),
                    // Only the offline stand-in needs an explicit label here.
                    snapshot.mode === 'offline'
                      ? h('span', { className: 'dsh-agchat-empty-mode' }, t('mode.offline'))
                       : null))),
         !viewing && visible && showScrollBottom && turns.length > 0 && localHistory === null
          ? h(TurnNavigation, { key: viewingId || currentSessionId, turns, active: activeTurn,
            onJump: jumpToTurn, panelId: `${viewId}-turn-list`, t })
          : null),
         viewing && sessionMenuAnchor !== 'composer' ? null : h('div', { className: 'dsh-agchat-composer', ref: composerRef },
           !viewing && showScrollBottom && transcript.length > 0 && localHistory === null
            ? h('button', {
              type: 'button',
              className: 'dsh-agchat-scroll-bottom',
              title: t('scroll.bottom'),
              'aria-label': t('scroll.bottom'),
              onClick: () => { scrollToBottom(); scrollRef.current?.focus({ preventScroll: true }) },
            }, h(ArrowDownIcon, { size: 16 }))
            : null,
           viewing ? null : h(React.Fragment, null,
            renderFailure(),
           resumeOptionsWarning === null ? null : h('div', { key: resumeOptionsWarning.id, className: 'dsh-agchat-banner dsh-agchat-resume-options', 'data-level': 'warn' },
             h('div', { className: 'dsh-agchat-banner-text' },
               h('div', { id: `${viewId}-resume-options`, role: 'alert' }, h('div', null, t('error.resume-options-changed'), ' ', t('resumeOptions.review')),
                 h('ul', null, resumeOptionsWarning.changes.map(change => h('li', { key: change.kind },
                   t('resumeOptions.change', { option: t(`resumeOptions.${change.kind}`), previous: change.previous,
                     current: change.current ?? t('resumeOptions.unreported') }))))),
               hasDraft ? h('button', { type: 'button', className: 'dsh-agchat-button', disabled: !canSend,
                 'aria-describedby': `${viewId}-resume-options`,
                 onClick: () => void send(resumeOptionsWarning.id) }, t('resumeOptions.send')) : null)),
          !permissionWaiting || viewing ? null : h(PermissionCard, {
            permission,
            t,
            disabled: pending || stale,
            choose: optionId => void run(() => postAction('/permission', { optionId, requestId: permission.id })),
          }),
          !elicitationWaiting || viewing ? null : h(ElicitationCard, {
            elicitation,
            t,
            disabled: pending || stale,
            respond: payload => void run(() => postAction('/elicitation', { ...payload, requestId: elicitation.id })),
          }),
          readingFiles > 0
            ? h('div', {
              id: readingId,
              className: 'dsh-agchat-draft-waiting',
              role: 'status',
              'aria-live': 'polite',
            }, t('attach.reading'))
            : null,
          canQueue
            ? h('div', { id: draftWaitingId, className: 'dsh-agchat-draft-waiting' }, t('draft.waiting'))
            : null,
          queued === null
            ? null
            : h('div', {
              className: 'dsh-agchat-queued',
              'data-status': queued.status,
              'data-editing': queueEditing ? 'true' : undefined,
              role: 'group',
              'aria-label': queueLabel,
              title: queueEditing ? undefined : queueLabel,
            },
            h('span', { className: 'dsh-agchat-sr', role: 'status', 'aria-live': 'polite' }, queueLabel),
            queueEditing
              ? h('div', { className: 'dsh-agchat-queued-main dsh-agchat-queued-edit' },
                h('label', { className: 'dsh-agchat-queued-label', htmlFor: queueEditorId }, t('queue.edit')),
                h('textarea', {
                  ref: queueEditRef,
                  id: queueEditorId,
                  className: 'dsh-agchat-queued-input',
                  value: queueEdit.text,
                  rows: 2,
                  spellCheck: false,
                  'aria-label': t('queue.edit'),
                  onChange: (event) => setQueueEdit(current => current === null
                    ? current
                    : { ...current, text: event.target.value }),
                  onKeyDown: onQueueEditKeyDown,
                }))
              : h('div', { className: 'dsh-agchat-queued-main' },
                h('span', { className: 'dsh-agchat-queued-label', 'aria-hidden': 'true' }, queueLabel),
                h('span', {
                  className: 'dsh-agchat-queued-text',
                  title: typeof queued.text === 'string' && queued.text !== '' ? queued.text : queuePreview,
                }, queuePreview)),
            queueAttachments === 0
              ? null
              : h('span', { className: 'dsh-agchat-queued-count' }, t('attachments.count', { count: queueAttachments })),
            h('span', { className: 'dsh-agchat-spacer' }),
            ...renderQueueActions()),
          idleResumable
            ? h('div', { className: 'dsh-agchat-idle-session', role: 'status' },
              h('span', { className: 'dsh-agchat-idle-session-badge' }, t('idle.badge')),
              h('span', { className: 'dsh-agchat-idle-session-text' }, t('idle.banner')),
              h('button', {
                type: 'button',
                className: 'dsh-agchat-button',
                disabled: pending || resumeBusy || historyViewBusy,
                'aria-busy': resumeBusy ? 'true' : undefined,
                onClick: () => { void resumeIdleSession() },
              }, resumeBusy ? t('history.resuming') : t('action.resumeIdle')))
            : null,
          renderForkConfirm(),
          renderHandoffConfirm(),
          renderHandoffPanel(),
           renderPlanDock()),
          h('div', {
            className: 'dsh-agchat-card',
            ref: cardRef,
            'data-suspended': idleResumable ? 'true' : undefined,
            'data-dragging': dragging ? 'true' : undefined,
            onDragEnter: onComposerDragEnter,
            onDragOver: onComposerDragOver,
            onDragLeave: onComposerDragLeave,
            onDrop: onComposerDrop,
          },
            dragging
              ? h('div', { className: 'dsh-agchat-drop-hint', 'aria-hidden': 'true' }, t('drop.hint'))
              : null,
            // Disconnected, the card is just the way in: project + Start.
            showStartCard
              ? h(React.Fragment, null,
                sessionMenuAnchor === 'composer' ? renderSessionMenu() : null,
                renderStartCard())
              : h(React.Fragment, null,
            renderMenu(),
            attachments.length === 0 || viewing ? null : h('div', {
              className: 'dsh-agchat-draft-attachments',
              ref: draftAttachmentsRef,
              role: 'group',
              'aria-label': t('attachments.count', { count: attachments.length }),
            }, attachments.map(attachment => {
              const isImage = attachment.mimeType.startsWith('image/')
              const src = isImage ? `data:${attachment.mimeType};base64,${attachment.data}` : null
              return h(AttachmentChip, {
                key: attachment.key,
                label: `${isImage ? '' : '📄 '}${attachment.name}`,
                previewSrc: src,
                previewLabel: isImage ? t('attach.preview', { name: attachment.name }) : undefined,
                onPreview: src === null ? undefined : (event) => openPreviewImage({ name: attachment.name, src }, event.currentTarget),
                removeLabel: t('action.remove', { name: attachment.name }),
                onRemove: (event) => {
                  setAttachments(current => current.filter(candidate => candidate.key !== attachment.key))
                  // Keep keyboard focus after removing its button; a touch tap
                  // should not open the software keyboard just to remove a file.
                  if (event.detail === 0 || !hasCoarsePointer()) textareaRef.current?.focus({ preventScroll: true })
                },
                disabled: pending || resumeBusy || historyViewBusy,
              })
            })),
            h('textarea', {
              ref: textareaRef,
              className: 'dsh-agchat-input',
              value: text,
              rows: 1,
              spellCheck: false,
              disabled: (!connected && !idleResumable) || viewing || historyViewBusy,
              placeholder: viewing
                ? t('placeholder.viewing')
                : initialLoading
                ? t('placeholder.loading')
                : startupFailed
                  ? t('placeholder.unavailable')
                  : working
                  ? t('placeholder.working')
                  : (connected
                    ? t('placeholder.ready')
                    : t('placeholder.idleResumable')),
              'aria-label': t('composer.label'),
              'aria-keyshortcuts': '/',
              'aria-controls': composerMenu && menuRows.length > 0 ? MENU_LIST_ID : undefined,
              'aria-activedescendant': composerMenu && menuActiveIndex >= 0 ? menuRowId(menuActiveIndex) : undefined,
              'aria-describedby': readingFiles > 0
                ? readingId
                : canQueue ? draftWaitingId : undefined,
              enterKeyHint: working ? 'enter' : 'send',
              onChange: onComposerChange,
              onKeyDown: onComposerKeyDown,
              onBlur: (event) => {
                if (composerMenu && !menuRef.current?.contains(event.relatedTarget)) closeMenu(false)
              },
              onPaste: onComposerPaste,
              onSelect: rememberCaret,
              onKeyUp: rememberCaret,
              onClick: rememberCaret,
            }),
            h('div', { className: 'dsh-agchat-toolbar' },
              h('input', {
                ref: fileRef,
                type: 'file',
                multiple: true,
                className: 'dsh-agchat-sr',
                tabIndex: -1,
                'aria-hidden': 'true',
                onChange: (event) => void addFiles(event),
              }),
              h('button', {
                ref: plusRef,
                type: 'button',
                className: 'dsh-agchat-add',
                'data-open': menuOrigin === 'button' ? 'true' : undefined,
                'aria-haspopup': 'listbox',
                'aria-expanded': menuOrigin === 'button',
                'aria-controls': menuOrigin === 'button' ? MENU_ID : undefined,
                'aria-label': t('menu.open'),
                title: historyViewBusy ? t('history.local.busy') : t('menu.open'),
                disabled: viewing || historyViewBusy,
                onClick: () => {
                  if (menu !== null && menu.origin === 'button') {
                    closeMenu(true)
                    return
                  }
                  const anchor = lastCaretRef.current === null
                    ? text.length
                    : Math.max(0, Math.min(lastCaretRef.current, text.length))
                  openMenu('button', anchor, anchor)
                },
              },
              h(PlusIcon, { size: 14 })),
              composerHint === ''
                ? null
                : h('span', { className: 'dsh-agchat-composer-hint' }, composerHint),
              h('span', { className: 'dsh-agchat-spacer' }),
              showModeChip
                ? h('button', {
                  ref: modeRef,
                  type: 'button',
                  className: 'dsh-agchat-mode',
                  'data-mode': modeValue,
                  'data-warn': modeValue === 'default' ? undefined : 'true',
                  'data-open': menuOrigin === 'mode' ? 'true' : undefined,
                  'data-pending': modePending ? 'true' : undefined,
                  disabled: !connected || modeOption === null || viewing || historyViewBusy,
                  title: modeChipAria,
                  'aria-label': modeChipAria,
                  'aria-haspopup': 'menu',
                  'aria-expanded': menuOrigin === 'mode',
                  'aria-controls': menuOrigin === 'mode' ? MENU_ID : undefined,
                  onClick: () => {
                    if (menu !== null && menu.origin === 'mode') {
                      closeMenu(true)
                      return
                    }
                    openModeMenu()
                  },
                },
                h('span', { className: 'dsh-agchat-mode-icon', 'aria-hidden': 'true' },
                  h(PermissionModeIcon, { mode: modeValue, size: 15 })),
                modePending
                  ? h('span', { className: 'dsh-agchat-pending-tag', 'aria-hidden': 'true' }, t('menu.pendingTag'))
                  : null,
                h('span', {
                  className: 'dsh-agchat-mode-chevron',
                  'data-open': menuOrigin === 'mode' ? 'true' : undefined,
                  'aria-hidden': 'true',
                }, h(ChevronDownIcon, { size: 12 }))) : null,
              modelOption === null && effortOption === null ? null : h('div', { className: 'dsh-agchat-config-pickers' },
                renderConfigPicker('model', modelOption, modelName, modelPending, modelRef, MODEL_REASON_ID),
                renderConfigPicker('effort', effortOption, effortName, effortPending, effortRef, EFFORT_REASON_ID)),
              working
                ? h('div', { className: 'dsh-agchat-send-group' },
                  hasDraft
                    ? h('button', {
                      type: 'button',
                      className: 'dsh-agchat-send dsh-agchat-queue',
                      title: queueButtonTitle,
                      'aria-label': queueButtonTitle,
                      disabled: !canQueue,
                      onClick: queueDraft,
                    }, h(SendIcon, { size: 16 }))
                    : null,
                  h('button', {
                    type: 'button',
                    className: 'dsh-agchat-send dsh-agchat-stop',
                    title: t('action.cancel'),
                    'aria-label': t('action.cancel'),
                    disabled: pending || snapshot.cancelRequested === true,
                    onClick: () => void run(() => postAction('/cancel', {})),
                  }, h(StopIcon, { size: 16 })))
                : h('button', {
                  type: 'button',
                  className: 'dsh-agchat-send',
                  title: t('action.send'),
                  'aria-label': t('action.send'),
                   disabled: !canSend || resumeOptionsWarning !== null,
                  onClick: () => void send(),
                  }, h(SendIcon, { size: 16 }))))),
           // Keep session stats below the bordered input card, in the composer column.
           viewing ? null : renderComposerDock(),
        previewImage === null
          ? null
          : h('div', {
            className: 'dsh-agchat-lightbox',
            role: 'dialog',
            'aria-modal': inRightSidebar ? undefined : 'true',
            'aria-label': previewImage.name,
            onKeyDown: onPreviewKeyDown,
            onClick: (event) => {
              if (event.target === event.currentTarget) closePreviewImage()
            },
          },
          h('div', { className: 'dsh-agchat-lightbox-card' },
            h('div', { className: 'dsh-agchat-lightbox-head' },
              h('span', { className: 'dsh-agchat-lightbox-title' }, previewImage.name),
              h('button', {
                ref: previewCloseRef,
                type: 'button',
                className: 'dsh-agchat-menu-icon',
                title: t('attach.closePreview'),
                'aria-label': t('attach.closePreview'),
                onClick: closePreviewImage,
              }, '×')),
            h('img', { className: 'dsh-agchat-lightbox-img', src: previewImage.src, alt: previewImage.name })))))
    }

    /**
     * Localize one settings failure. Known Host codes get this plugin's own
     * wording; anything else keeps the Host's message as the detail.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - translator.
     * @param {{code: string, message: string}} error - failed settings answer.
     * @returns {string} display text.
     */
    function settingsErrorText(t, error) {
      if (error.code === 'cli-not-found-at') {
        return t('settings.error.cli-not-found-at', { path: error.path ?? '' })
      }
      const known = {
        busy: 'settings.error.busy',
        'settings-session-active': 'settings.error.session-active',
        'settings-read-only': 'settings.error.not-writable',
        'not-writable': 'settings.error.not-writable',
        'read-only': 'settings.error.not-writable',
        'invalid-request': 'settings.error.invalid-value',
        'process-check-unavailable': 'settings.error.platform-unsupported',
        'platform-unsupported': 'settings.error.platform-unsupported',
        'cli-not-found-blank': 'settings.error.cli-not-found-blank',
        'cli-not-found': 'settings.error.command-not-found',
        'command-not-found': 'settings.error.command-not-found',
        'command-not-absolute': 'settings.error.command-not-absolute',
        'invalid-number': 'settings.error.invalid-number',
        'idle-timeout-out-of-range': 'settings.error.idle-timeout-out-of-range',
        'attachment-size-out-of-range': 'settings.error.attachment-size-out-of-range',
        'invalid-value': 'settings.error.invalid-value',
        'settings-save-failed': 'settings.error.save-failed',
      }
      const key = known[error.code]
      if (key !== undefined) return t(key)
      return error.message !== ''
        ? t('settings.error.withMessage', { message: error.message })
        : t('settings.error.generic')
    }

    /**
     * Whether a failed save left the stored value unknown. A lost response or
     * a reload in progress can follow a successful write; an ordinary error
     * envelope is a definitive refusal and must not be reconciled by reading.
     * @param {{code: string, message: string}} error - failed save answer.
     * @returns {boolean} true when a GET may be the only evidence of success.
     */
    function isAmbiguousSettingsFailure(error) {
      if (error.code === 'settings-unreachable' || error.code === 'reloading') return true
      return error.code === 'settings-failed' && /HTTP (404|502|503)\b/.test(error.message)
    }

    /**
     * Localize one discovery source value without hiding an unfamiliar one.
     * @param {Function} t - translator.
     * @param {string} source - Host-reported source such as `path`.
     * @returns {string} display label.
     */
    function settingsSourceText(t, source) {
      const known = {
        configured: 'settings.source.configured',
        default: 'settings.source.default',
        path: 'settings.source.path',
      }
      const key = known[source]
      return key === undefined ? source : t(key)
    }

    /**
     * Split a `cli-not-found` save refusal into the blank auto-search case and
     * the explicit path case, so the message names what was actually checked.
     * @param {{code: string, message: string}} error - failed save answer.
     * @param {string} command - trimmed command that was sent.
     * @returns {{code: string, message: string, path?: string}} error to display.
     */
    function settingsSaveError(error, command) {
      if (error.code !== 'cli-not-found') return error
      return command === ''
        ? { code: 'cli-not-found-blank', message: '' }
        : { code: 'cli-not-found-at', message: '', path: command }
    }

    /**
     * Accept only the settings shape the page can render; reject anything else
     * instead of filling the inputs with unusable values.
     * @param {unknown} value - `/settings` value.
     * @returns {{mode: 'offline' | 'real', command: string | null, idleTimeoutMs: number, maxAttachmentBytes: number, platform: string, writable: boolean} | null} normalized settings, or null.
     */
    function normalizeSettingsView(value) {
      if (value === null || typeof value !== 'object') return null
      const mode = value.mode === 'real' ? 'real' : value.mode === 'offline' ? 'offline' : null
      const idle = Number(value.idleTimeoutMs)
      const max = Number(value.maxAttachmentBytes)
      if (mode === null || !Number.isSafeInteger(idle) || idle < 0
        || !Number.isSafeInteger(max) || max <= 0) {
        return null
      }
      return {
        mode,
        command: typeof value.command === 'string' && value.command !== '' ? value.command : null,
        idleTimeoutMs: idle,
        maxAttachmentBytes: max,
        platform: typeof value.platform === 'string' && value.platform !== '' ? value.platform : 'unknown',
        writable: value.writable === true,
      }
    }

    /**
     * Turn accepted settings into editable input values.
     * @param {ReturnType<typeof normalizeSettingsView>} value - accepted settings.
     * @returns {{command: string, idleMinutes: string, attachmentMB: string}} form draft.
     */
    function settingsDraft(value) {
      return {
        command: value.command ?? '',
        idleMinutes: String(value.idleTimeoutMs / 60_000),
        attachmentMB: String(value.maxAttachmentBytes / 1_000_000),
      }
    }

    /**
     * Whether the form holds values different from the accepted settings.
     * @param {ReturnType<typeof normalizeSettingsView>} value - accepted settings.
     * @param {ReturnType<typeof settingsDraft>} draft - current form values.
     * @returns {boolean} true when a save would write something.
     */
    function settingsDraftIsDirty(value, draft) {
      return draft.command.trim() !== (value.command ?? '')
        || parseSettingsUnit(draft.idleMinutes, 60_000) !== value.idleTimeoutMs
        || parseSettingsUnit(draft.attachmentMB, 1_000_000) !== value.maxAttachmentBytes
    }

    /** Convert displayed units to the Host's integer units without drifting on reload. */
    function parseSettingsUnit(text, scale) {
      const raw = text.trim()
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) return null
      const value = Number(raw)
      const converted = Math.round(value * scale)
      return Number.isSafeInteger(converted) && (converted > 0 || value === 0) ? converted : null
    }

    /**
     * Whether a freshly read value is the one a save attempt sent. A lost
     * response can follow a successful write, so this is the only way to
     * treat a failed POST as saved.
     * @param {ReturnType<typeof normalizeSettingsView> | null} value - re-read settings.
     * @param {{mode: string, command: string, idleTimeoutMs: number, maxAttachmentBytes: number}} sent - attempted payload.
     * @returns {boolean} true when the stored values match the attempt.
     */
    function settingsMatchAttempt(value, sent) {
      return value !== null
        && value.mode === sent.mode
        && (value.command ?? '') === sent.command
        && value.idleTimeoutMs === sent.idleTimeoutMs
        && value.maxAttachmentBytes === sent.maxAttachmentBytes
    }

    /**
     * Bundle configuration rendered on the Plugins page. The slot contract
     * calls this entry for both views, while a bundle's configuration only
     * renders the page form.
     * @param {{view: 'summary' | 'page', t: Function}} props - owner view and translator.
     * @returns {object | null} page body, or null for a summary request.
     */
    function SettingsPanel(props) {
      if (props.view !== 'page') return null
      return h(React.Fragment, null,
        h('style', { 'data-dsh-plugin': 'antigravity-settings' }, SETTINGS_STYLE),
        h(SettingsPage, { t: props.t }))
    }

    function settingsCliUpdateText(t, action, update, error) {
      if (action === 'update-install') return t('diag.cli.updating')
      if (action === 'update-check') return t('diag.cli.checking')
      if (error !== null) {
        const keys = {
          busy: 'updateBusy', 'update-unavailable': 'updateUnavailable',
          'process-check-unavailable': 'updateProcessCheckUnavailable',
          'update-platform-unsupported': 'updatePlatformUnsupported',
          'update-permission-denied': 'updatePermissionDenied',
          'update-checksum-mismatch': 'updateChecksumMismatch',
          'update-archive-invalid': 'updateArchiveInvalid',
          'update-network-error': 'updateNetworkError',
          'update-in-progress': 'updateInProgress', 'update-disposed': 'updateDisposed',
          disposed: 'updateDisposed',
        }
        return t(`diag.cli.${Object.hasOwn(keys, error.code) ? keys[error.code] : 'updateError'}`)
      }
      if (update?.updateAvailable === true && update.latestVersion !== null) {
        return t('diag.cli.updateAvailable', { version: update.latestVersion })
      }
      if (update?.updatedToVersion != null) return t('diag.cli.updated', { version: update.updatedToVersion })
      if (update?.latestVersion != null) {
        return t(update.updateAvailable === false ? 'diag.cli.upToDate' : 'diag.cli.latestKnown', { version: update.latestVersion })
      }
      return null
    }

    /**
     * Connection settings backed by the Host's `/settings` routes. The form is
     * explicit: discovery only inspects the filesystem, and saving never starts
     * a process. After a save the Host may reload the plugin, so success is
     * followed by a bounded re-read of the route.
     * @param {{t: Function}} props - translator.
     * @returns {object} rendered page section.
     */
    function SettingsPage({ t }) {
      const titleId = useId()
      const commandId = useId()
      const idleId = useId()
      const maxId = useId()
      const [status, setStatus] = useState('loading')
      const [settings, setSettings] = useState(null)
      const [draft, setDraft] = useState(null)
      const [busy, setBusy] = useState(null)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [discovered, setDiscovered] = useState(null)
      const [discoverError, setDiscoverError] = useState(null)
      const [reloadConfirm, setReloadConfirm] = useState(false)
      const [cliUpdateResult, setCliUpdateResult] = useState(null)
      const mountedRef = useRef(true)

      useEffect(() => {
        let active = true
        mountedRef.current = true
        void (async () => {
          const result = await readSettings()
          if (!active) return
          if (!result.ok) {
            setError(result.error)
            setStatus('error')
            return
          }
          const value = normalizeSettingsView(result.value)
          if (value === null) {
            setError({ code: 'invalid-value', message: 'the settings answer was not usable' })
            setStatus('error')
            return
          }
          setSettings(value)
          setDraft(settingsDraft(value))
          setError(null)
          setStatus('ready')
        })()
        return () => {
          active = false
          mountedRef.current = false
        }
      }, [])

      /**
       * Re-read the route without losing the form on a transient failure.
       * @returns {Promise<void>} resolves after the request settles.
       */
      const reload = async () => {
        setStatus('loading')
        setError(null)
        setNotice(null)
        setDiscovered(null)
        setDiscoverError(null)
        setReloadConfirm(false)
        setCliUpdateResult(null)
        const result = await readSettings()
        if (!mountedRef.current) return
        if (!result.ok) {
          setError(result.error)
          setStatus('error')
          return
        }
        const value = normalizeSettingsView(result.value)
        if (value === null) {
          setError({ code: 'invalid-value', message: 'the settings answer was not usable' })
          setStatus('error')
          return
        }
        setSettings(value)
        setDraft(settingsDraft(value))
        setStatus('ready')
      }

      /**
       * Apply one field edit and clear stale feedback.
       * @param {object} patch - draft fields to replace.
       * @returns {void}
       */
      const updateDraft = patch => {
        setDraft(current => current === null ? current : { ...current, ...patch })
        setNotice(null)
        setError(null)
        setReloadConfirm(false)
        // A lookup belongs to the text it was run with; editing the path makes
        // the old candidate stale even though "Use this path" is still visible.
        if (patch.command !== undefined) {
          setDiscovered(null)
          setDiscoverError(null)
        }
      }

      /**
       * Validate the draft and store it through the explicit save route.
       * @returns {Promise<void>} resolves after the save and re-read settle.
       */
      const save = async () => {
        if (settings === null || draft === null || busy !== null) return
        const mode = settings.platform === 'linux' ? 'real' : settings.mode
        if (mode === settings.mode && !settingsDraftIsDirty(settings, draft)) {
          setNotice({ kind: 'no-changes' })
          return
        }
        const command = draft.command.trim()
        const idleTimeoutMs = parseSettingsUnit(draft.idleMinutes, 60_000)
        const maxAttachmentBytes = parseSettingsUnit(draft.attachmentMB, 1_000_000)
        if (idleTimeoutMs === null || maxAttachmentBytes === null) {
          setError({ code: 'invalid-number', message: '' })
          return
        }
        if (idleTimeoutMs !== 0 && (idleTimeoutMs < 50 || idleTimeoutMs > 86400000)) {
          setError({ code: 'idle-timeout-out-of-range', message: '' })
          return
        }
        if (maxAttachmentBytes < 1 || maxAttachmentBytes > 4194304) {
          setError({ code: 'attachment-size-out-of-range', message: '' })
          return
        }
        setBusy('save')
        setCliUpdateResult(null)
        setError(null)
        setNotice(null)
        setDiscovered(null)
        setDiscoverError(null)
        setReloadConfirm(false)
        const sent = {
          mode,
          command,
          idleTimeoutMs,
          maxAttachmentBytes,
        }
        const before = settings
        const result = await saveSettings(sent)
        if (!mountedRef.current) return
        if (!result.ok) {
          // An explicit error envelope is definitive. Only a lost response or
          // a reload in progress can follow a successful write, so only those
          // cases may reconcile by reading the stored values back.
          if (!isAmbiguousSettingsFailure(result.error)) {
            setError(settingsSaveError(result.error, command))
            setBusy(null)
            return
          }
          const check = await readSettingsAfterRestart()
          if (!mountedRef.current) return
          const checked = check.ok ? normalizeSettingsView(check.value) : null
          if (settingsMatchAttempt(checked, sent) && !settingsMatchAttempt(before, sent)) {
            setSettings(checked)
            setDraft(settingsDraft(checked))
            setError(null)
            setNotice({ kind: 'saved' })
          } else {
            setError(result.error)
          }
          setBusy(null)
          return
        }
        const saved = normalizeSettingsView(result.value)
        if (saved !== null) {
          setSettings(saved)
          setDraft(settingsDraft(saved))
        }
        setNotice({ kind: 'saved' })
        // The Host reconciles configuration before answering, so an immediate
        // read normally confirms the new values; a short bounded retry covers
        // the plugin restart that follows an ordinary profile edit.
        const fresh = await readSettingsAfterRestart()
        if (!mountedRef.current) return
        const freshValue = fresh.ok ? normalizeSettingsView(fresh.value) : null
        if (freshValue === null) {
          setNotice({ kind: 'saved-refetch-failed' })
        } else {
          setSettings(freshValue)
          setDraft(settingsDraft(freshValue))
          setNotice({ kind: 'saved' })
        }
        setBusy(null)
      }

      /**
       * Ask the Host to resolve the typed command on its filesystem. The
       * candidate is only offered; it is never applied or launched here.
       * @returns {Promise<void>} resolves after the lookup settles.
       */
      const discover = async () => {
        if (settings === null || draft === null || busy !== null) return
        const command = draft.command.trim()
        setBusy('discover')
        setDiscoverError(null)
        setDiscovered(null)
        setError(null)
        setNotice(null)
        const result = await discoverSettingsCommand(command)
        if (!mountedRef.current) return
        setBusy(null)
        if (!result.ok) {
          setDiscoverError(result.error)
          return
        }
        setDiscovered({
          query: command,
          path: typeof result.value.path === 'string' && result.value.path !== '' ? result.value.path : null,
          source: typeof result.value.source === 'string' && result.value.source !== '' ? result.value.source : null,
        })
      }

      const pathChanged = settings !== null && draft !== null && draft.command.trim() !== (settings.command ?? '')
      const canUpdate = settings?.platform === 'linux' && settings.mode === 'real'
        && settings.command?.startsWith('/') === true && !pathChanged
      const cliUpdate = cliUpdateResult?.command === settings?.command ? cliUpdateResult?.value ?? null : null
      const cliUpdateError = cliUpdateResult?.command === settings?.command ? cliUpdateResult?.error ?? null : null
      const updateAvailable = canUpdate && cliUpdate?.updateAvailable === true && cliUpdate.latestVersion !== null
      const canInstall = updateAvailable && settings.writable
      const runCliUpdate = async kind => {
        if (!canUpdate || busy !== null || (kind === 'install' && !canInstall)) return
        const command = settings.command
        setBusy(kind === 'install' ? 'update-install' : 'update-check')
        try {
          // The Host chooses the saved binary; no draft path is sent here.
          const result = kind === 'install' ? await postAction('/cli-update/install', {}) : await postAction('/cli-update/check', {})
          if (!mountedRef.current) return
          setCliUpdateResult({
            command,
            value: result.value === undefined ? cliUpdate : normalizeCliUpdate(result.value),
            error: result.ok === true ? null : result.error ?? { code: 'update-failed' },
          })
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      const header = h('header', { className: 'dsh-agchat-settings-block dsh-agchat-settings-head' },
        h('h3', { className: 'dsh-agchat-settings-title', id: titleId }, t('settings.title')))

      if (status === 'loading') {
        return h('section', { className: 'dsh-agchat-settings', 'aria-labelledby': titleId, 'aria-busy': 'true' },
          header,
          h('div', { className: 'dsh-agchat-settings-block dsh-agchat-settings-status', role: 'status' }, t('settings.loading')))
      }
      if (status === 'error' || settings === null || draft === null) {
        return h('section', { className: 'dsh-agchat-settings', 'aria-labelledby': titleId },
          header,
          h('div', { className: 'dsh-agchat-settings-block' },
          h('p', { className: 'dsh-agchat-settings-error', role: 'alert' },
            t('settings.loadError'),
            ' ',
            error === null ? null : settingsErrorText(t, error)),
          h('div', { className: 'dsh-agchat-settings-actions' },
            h('button', {
              type: 'button',
              className: 'dsh-agchat-settings-button',
              onClick: () => void reload(),
            }, t('settings.retry')))))
      }

      const supportsReal = settings.platform === 'linux'
      const activatesReal = supportsReal && settings.mode !== 'real'
      const writable = settings.writable
      // In-flight saves replace the draft with the stored values; disabling the
      // fields keeps those completion writes from discarding a newer edit.
      const fieldsDisabled = !writable || busy !== null
      // Discovery is a read-only filesystem probe, so it stays available when
      // the profile cannot save; only a running request stops it.
      const commandDisabled = busy !== null
      const dirty = settingsDraftIsDirty(settings, draft)
      const busyLabel = busy === 'save'
        ? t('settings.saving')
        : busy === 'discover'
          ? t('settings.discovering')
          : null
      const noticeText = notice === null
        ? null
        : notice.kind === 'saved'
          ? t('settings.saved')
          : notice.kind === 'no-changes'
            ? t('settings.noChanges')
            : t('settings.savedRefetchFailed')
      const statusText = busyLabel ?? noticeText
      const statusTone = busyLabel !== null ? 'busy' : notice?.kind === 'saved' ? 'saved' : undefined

      return h('section', { className: 'dsh-agchat-settings', 'aria-labelledby': titleId },
        header,
        h('div', { className: 'dsh-agchat-settings-block' },
        writable
          ? null
          : h('p', { className: 'dsh-agchat-settings-warning', role: 'status' }, t('settings.readOnly')),
        supportsReal ? null : h('p', { className: 'dsh-agchat-settings-warning' }, t('settings.realUnavailable')),
        h('div', { className: 'dsh-agchat-settings-field' },
          h('label', { className: 'dsh-agchat-settings-label', htmlFor: commandId }, t('settings.command')),
          h('div', { className: 'dsh-agchat-settings-row' },
            h('input', {
              id: commandId,
              className: 'dsh-agchat-settings-input',
              type: 'text',
              value: draft.command,
              placeholder: t('settings.commandPlaceholder'),
              spellCheck: false,
              autoComplete: 'off',
              dir: 'ltr',
              disabled: commandDisabled,
              onChange: event => updateDraft({ command: event.target.value }),
            }),
            h('button', {
              type: 'button',
              className: 'dsh-agchat-settings-button',
              disabled: busy !== null,
              'aria-busy': busy === 'discover' ? 'true' : undefined,
              onClick: () => void discover(),
            }, busy === 'discover' ? t('settings.discovering') : t('settings.discover'))),
          h('p', { className: 'dsh-agchat-settings-note' },
            h('a', {
              href: AGY_DOCS_URL,
              target: '_blank',
              rel: 'noopener noreferrer',
            }, t('settings.docsLink'))),
          discoverError === null
            ? null
            : h('p', { className: 'dsh-agchat-settings-error', role: 'alert' },
              settingsErrorText(t, discoverError)),
          discovered === null
            ? null
            : h('div', { className: 'dsh-agchat-settings-candidate' },
              discovered.path === null
                ? h('span', { role: 'status' }, discovered.query === ''
                  ? t('settings.candidateNoneSearch')
                  : t('settings.candidateNoneAt', { path: discovered.query }))
                : h('div', { className: 'dsh-agchat-settings-candidate-row' },
                  h('code', { role: 'status' }, t('settings.candidateFound', { path: discovered.path })),
                  h('button', {
                    type: 'button',
                    className: 'dsh-agchat-settings-button',
                    disabled: busy !== null || draft.command === discovered.path,
                    onClick: () => updateDraft({ command: discovered.path }),
                  }, t('settings.useCandidate'))),
              discovered.source === null
                ? null
                : h('span', { className: 'dsh-agchat-settings-hint' },
                  t('settings.candidateSource', { source: settingsSourceText(t, discovered.source) }))))),
        supportsReal ? h('section', { className: 'dsh-agchat-settings-block', 'aria-labelledby': `${commandId}-updates` },
          h('h4', { className: 'dsh-agchat-settings-group-title', id: `${commandId}-updates` }, t('settings.updates')),
          h('div', { className: 'dsh-agchat-settings-actions' },
            h('button', {
              type: 'button', className: 'dsh-agchat-settings-button', disabled: !canUpdate || busy !== null,
              'aria-busy': busy === 'update-check' ? 'true' : undefined,
              onClick: () => void runCliUpdate('check'),
            }, t('diag.cli.checkUpdate')),
            canInstall ? h('button', {
              type: 'button', className: 'dsh-agchat-settings-button', disabled: busy !== null,
              'aria-busy': busy === 'update-install' ? 'true' : undefined,
              onClick: () => void runCliUpdate('install'),
            }, t('diag.cli.installUpdate', { version: cliUpdate.latestVersion })) : null),
          h('div', { className: 'dsh-agchat-settings-status', role: 'status' },
            canUpdate ? settingsCliUpdateText(t, busy, cliUpdate, cliUpdateError)
              : t(pathChanged && settings.mode === 'real' ? 'settings.updateUnsavedPath' : 'settings.updateSavePath')),
          canInstall && busy === null && cliUpdateError === null
            ? h('p', { className: 'dsh-agchat-settings-hint' }, t('diag.cli.stopBeforeUpdate')) : null) : null,
        h('section', { className: 'dsh-agchat-settings-block', 'aria-labelledby': `${idleId}-group` },
        h('h4', { className: 'dsh-agchat-settings-group-title', id: `${idleId}-group` }, t('settings.limits')),
        h('div', { className: 'dsh-agchat-settings-grid' },
          h('div', { className: 'dsh-agchat-settings-field' },
            h('label', { className: 'dsh-agchat-settings-label', htmlFor: idleId }, t('settings.idleTimeout')),
            h('input', {
              id: idleId,
              className: 'dsh-agchat-settings-input dsh-agchat-settings-number',
              type: 'number',
              min: '0',
              max: '1440',
              step: 'any',
              inputMode: 'decimal',
              value: draft.idleMinutes,
              disabled: fieldsDisabled,
              'aria-describedby': `${idleId}-hint`,
              'aria-invalid': error?.code === 'idle-timeout-out-of-range' || undefined,
              onChange: event => updateDraft({ idleMinutes: event.target.value }),
            }),
            h('p', { className: 'dsh-agchat-settings-hint', id: `${idleId}-hint` },
              t('settings.idleTimeoutHint'))),
          h('div', { className: 'dsh-agchat-settings-field' },
            h('label', { className: 'dsh-agchat-settings-label', htmlFor: maxId }, t('settings.maxAttachment')),
            h('input', {
              id: maxId,
              className: 'dsh-agchat-settings-input dsh-agchat-settings-number',
              type: 'number',
              min: '0.000001',
              max: '4.194304',
              step: 'any',
              inputMode: 'decimal',
              value: draft.attachmentMB,
              disabled: fieldsDisabled,
              'aria-invalid': error?.code === 'attachment-size-out-of-range' || undefined,
              onChange: event => updateDraft({ attachmentMB: event.target.value }),
            })))),
        h('footer', { className: 'dsh-agchat-settings-block dsh-agchat-settings-footer' },
        error === null
          ? null
          : h('p', { className: 'dsh-agchat-settings-error', role: 'alert' }, settingsErrorText(t, error)),
        h('div', { className: 'dsh-agchat-settings-actions' },
          h('span', { className: 'dsh-agchat-settings-status', role: 'status', 'data-tone': statusTone }, statusText),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-settings-button',
            disabled: busy !== null,
            onClick: () => {
              if (dirty) setReloadConfirm(true)
              else void reload()
            },
          }, t('settings.reload')),
          h('button', {
            type: 'button',
            className: 'dsh-agchat-settings-button',
            'data-variant': 'primary',
            disabled: !writable || busy !== null || (!dirty && !activatesReal),
            'aria-busy': busy === 'save' ? 'true' : undefined,
            title: writable && !dirty && !activatesReal ? t('settings.noChanges') : undefined,
            onClick: () => void save(),
          }, busy === 'save' ? t('settings.saving') : t(activatesReal ? 'settings.saveAndEnable' : 'settings.save'))),
        reloadConfirm
          ? h('div', { className: 'dsh-agchat-settings-confirm', role: 'group' },
            h('p', { className: 'dsh-agchat-settings-warning' }, t('settings.reloadConfirm')),
            h('div', { className: 'dsh-agchat-settings-actions' },
              h('button', {
                type: 'button',
                className: 'dsh-agchat-settings-button',
                disabled: busy !== null,
                onClick: () => {
                  setReloadConfirm(false)
                  void reload()
                },
              }, t('settings.reloadDiscard')),
              h('button', {
                type: 'button',
                className: 'dsh-agchat-settings-button',
                disabled: busy !== null,
                onClick: () => setReloadConfirm(false),
              }, t('settings.keepEditing'))))
          : null))
    }

    function RightChatTab({ t, useTabInfo }) {
      const { tab } = useTabInfo()
      return h(ChatPage, { t, inRightSidebar: true, visible: tab.visible })
    }

    return {
      inject: ['slots', 'locale', 'layout'],
      apply(ctx) {
        const bound = ctx.locale.bind(NS)
        const t = (key, params) => bound(key, params)
        /**
         * Read the Plugins page navigation service when this composition offers
         * it. It stays optional: without it the chat menu omits the entry.
         * @returns {{openBundle: (name: string) => void} | null} navigation service.
         */
        const pluginNavigation = () => {
          try {
            const navigation = ctx.get('pluginNavigation')
            return navigation !== undefined && navigation !== null && typeof navigation.openBundle === 'function'
              ? navigation
              : null
          } catch {
            return null
          }
        }
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'antigravity chat dictionaries')
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 12,
          locale: NS,
          label: () => t('panel'),
        }, SidebarPanelIcon))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({
            onClose: () => ctx.layout.selectPanel(null),
            canOpenPluginSettings: () => pluginNavigation() !== null,
            openPluginSettings: () => { pluginNavigation()?.openBundle(SETTINGS_KEY) },
          }),
        }, ChatPage))
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: SETTINGS_KEY,
          locale: NS,
        }, SettingsPanel))
        ctx.inject(['sidebarRightTabs'], (rightCtx) => {
          const title = () => t('panel')
          rightCtx.effect(() => rightCtx.sidebarRightTabs.register({
            id: PANEL_ID,
            kind: PANEL_ID,
            title,
            guide: [{ id: PANEL_ID, order: 60, title, icon: PanelIcon }],
          }), 'antigravity chat right sidebar type')
          rightCtx.slots.inject('sidebar.right.pane.tab', () => rightCtx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: PANEL_ID,
            locale: NS,
          }, RightChatTab))
        })
        ctx.effect(() => () => {
          try {
            const info = ctx.layout.panelInfo.getSnapshot()
            if (info !== null && info !== undefined && info.activePanelId === PANEL_ID) ctx.layout.selectPanel(null)
          } catch {
            // The layout service may already be gone with its own plugin.
          }
        }, 'antigravity chat leave own panel')
      },
    }
  },
})
