# Antigravity ACP for DSH Web

**English** · [简体中文](README.zh.md)

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)
[![npm](https://img.shields.io/npm/v/dsh-acp-agy?style=flat-square&color=f59e0b)](https://www.npmjs.com/package/dsh-acp-agy)
[![npm downloads](https://img.shields.io/npm/dm/dsh-acp-agy?style=flat-square&color=0891b2)](https://www.npmjs.com/package/dsh-acp-agy)
[![GitHub Release](https://img.shields.io/github/v/release/gehennawu/dsh-acp-agy?style=flat-square&color=4f46e5)](https://github.com/gehennawu/dsh-acp-agy/releases)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.3-ec4899?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Protocol](https://img.shields.io/badge/protocol-ACP%20v1-6366f1?style=flat-square)][acp]
[![License: MIT](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)

An unofficial, single-user ACP chat sidebar client for Antigravity in DSH Web. It connects DSH Web to the native `agy acp` process over the [Agent Client Protocol][acp]. Use it to chat with Antigravity, review its work and permission requests, or resume a native conversation without leaving DSH Web. It does not add Antigravity to DSH's model picker.

![Antigravity ACP sidebar in DSH Web](https://raw.githubusercontent.com/gehennawu/dsh-acp-agy/main/plugin/screenshots/main-sidebar.jpg)

## Installation

In DSH Web, open **Plugins → Add plugin** and enter `dsh-acp-agy@0.5.8` (or `dsh-acp-agy`). For a source checkout, select this package directory (`plugin/`), not the repository root. After installing, refresh the page and use the sidebar setup flow below.

**Platform support:** Linux supports real sessions, in-plugin CLI updates, terminal handoff, and process metrics. Windows (DSH Desktop) supports native Windows `agy.exe` (not WSL paths) and PowerShell terminal handoff, without in-plugin CLI self-update or detailed process metrics. macOS has preview support (unverified on macOS hardware) for real sessions (using `/bin/ps` admission), POSIX terminal handoff, in-plugin CLI updates, and standard CLI discovery (`~/.local/bin`, `~/.gemini/bin`, `PATH`, `/opt/homebrew/bin`, `/usr/local/bin`), without detailed process metrics.

## Start a chat

1. Open **Antigravity ACP** in the left sidebar to use the main area, or open it from the right sidebar's **+** menu to keep your DSH conversation visible. Both entries share the same Antigravity session. Opening a panel does not start a session.
2. On a fresh setup, confirm the detected CLI path or enter the absolute path manually, then select **Save and enable CLI**. If no executable is found, follow the [official installation guide][install] on the Linux, Windows, or macOS DSH Host, sign in (for example with `agy login`, or `agy login --no-browser` over SSH/headless), and check again. Detection and saving do not start the CLI.
3. A new chat defaults to the active DSH workspace, then the last workspace actually used by Antigravity in this browser, then the configured default. Pick a project to override it for this launch. If the agent supports multiple roots, you can include other registered workspaces. The plugin stops rather than silently dropping requested roots when that capability is unavailable.
4. Choose the project and click **New session** to start `agy`. Once connected, select the model and thinking level offered by the agent before sending your first message. Press **Enter** to send or **Shift+Enter** for a newline. Use **+ → Add attachment**, drag a file into the composer, or paste an image. Attachments require the corresponding agent capability and are rejected if unsupported.
5. To stop a response, select **Cancel turn**. Use **More → End session** to close the connection.

When disconnected with no conversation to continue, both entries show a centered launch card with a project picker and **New session**. The right sidebar previews the active DSH workspace's latest conversation when one exists. Choosing a folder never starts the agent. Selecting **New project…** opens DSH's directory browser to register a folder as a DSH workspace and select it for the next launch without starting `agy`. Creating a session does not send a draft.

Both entries show the same running or suspended session, even after a workspace switch. The message composer appears only once `agy` is connected, so you always see the live model, thinking level, and permission mode before sending. Use **Resume session** or **Continue session** to reopen the displayed chat (any unsent draft is preserved until you resume), or use the secondary strip below it to start a separate new chat. While connected, use **+** in the header and confirm inline to end the current session and choose a project for a fresh chat. This action is unavailable during a turn.

Fresh installations do not fall back to a stand-in. The bundled stand-in remains available to tests and advanced profiles that explicitly set `mode: offline`.

## Configuration

Open **More → Plugin settings** (which opens a viewport-centered settings modal directly from the chat header) or **Plugins → Antigravity ACP** and find **Connection & session** on the plugin's detail page. Set the CLI executable, default permission mode, idle timeout, per-file attachment limit, and chat preferences. On Linux, Windows, and macOS (preview), **Save and enable CLI** switches the plugin to real Antigravity; the settings page does not offer a stand-in mode switch. End any active session and wait for the child to exit before saving.

![Antigravity ACP plugin settings modal](https://raw.githubusercontent.com/gehennawu/dsh-acp-agy/main/plugin/screenshots/settings.png)

Leave the executable field blank and run detection to search the official install directories (`~/.local/bin`, `~/.gemini/bin` on POSIX; `%LOCALAPPDATA%\agy\bin` on Windows), then the DSH Host's `PATH` (plus `/opt/homebrew/bin` and `/usr/local/bin` on macOS). Confirm the result or enter the full path to `agy` (`agy.exe` on Windows). Discovery checks the file, not its authenticity or version, and does not run it. Install the [official Antigravity CLI][install] and sign in from a terminal on the **DSH Host** (`agy login`, or `agy login --no-browser` on headless Linux; `agy login --status` checks sign-in status), not necessarily the computer running your browser. Saving settings does not start a session; start it explicitly in the sidebar.

Switching between direct API and Gateway, or from either back to CLI login, can affect other ACP clients sharing the same home. After a successful settings save leaving a third-party key or Gateway route, when no agy process is running, the plugin moves the small `~/.gemini/antigravity-cli/cache/acp-auth-state.json` method selector to a unique `.dsh-*.bak` sibling **only** if it contains nothing but the previous profile's exact method ID (`gemini-api-key` for direct, `gateway` for Gateway). It skips custom homes and explicit API key, gateway or ADC environment overrides. It never edits OAuth tokens or the keyring. To undo while agy is stopped, restore the backup to its original name only if no new selector exists.

**Experimental Gateway (GenAI).** Add a separate third-party profile and select Gateway. Use only a trusted gateway that permits this use and accepts Bearer authentication on native Gemini routes. Enter its HTTPS base URL (HTTP only on loopback), key, exact primary model ID and optionally a Flash Lite ID. Leaving Flash Lite blank requests the configured primary ID for lightweight tasks; changing the model later in chat does not change that tier. This does not guarantee title generation or Google Search support. Note that upstream Antigravity CLI enforces a fixed 60-second response-header timeout on gateway turns. Host administrator policies may override environment settings; do not use with conflicting managed gateway settings.

Valid Gateway profiles enable `--process-per-session` when the CLI meets the multi-session version floor and fall back to a single `agy acp` process otherwise. The child receives the gateway environment and the experimental `AGY_ACP_ENABLE_GATEWAY_AUTH` switch. The plugin requires an advertised `gateway` method and successful ACP authentication, and confirms the configured primary model ID for new, resumed, and forked chats. There is no automatic retry via Google or direct API. Existing direct API profiles are not migrated. Saving a profile makes no inference request.

For advanced settings or profiles without a config editor, use the `dsh-acp-agy:antigravity-chat` loader row. The [bundled defaults](cordis.patch.yml) leave real mode disabled:

```yaml
config:
  mode: real
  real:
    enabled: true
    command: /absolute/path/to/agy
    args: ['acp', '--process-per-session']
```

Initial setup does not install the CLI or sign in for you. Real mode requires both `real.enabled: true` and a configured `real.command`. Keep the absolute executable path for quota reads and terminal handoff.

On Linux and macOS (preview), **CLI updates → Check for updates** checks the saved CLI and streams live progress and step logs. If a newer version is found, end any active Antigravity sessions before clicking **Update to …**. On Windows, update the CLI using the official instructions. Merely opening or saving settings does not check or install updates.

These owner-only management actions run on the Host, not through ACP. Saving edits this plugin's configuration. Installing downloads the official release, checks the manifest's SHA-512 digest, and atomically replaces the resolved CLI file (the target of a symlink), preserving its Unix access bits. An unverifiable or mismatched version **after replacement** is reported separately; the old file is not automatically restored. Check the installation before starting another session. These actions are not available to the agent as tools.

| Setting | Effect |
| --- | --- |
| `sessionWorkingDirectory` | Absolute fallback project directory. Without a configured fallback, the plugin uses the DSH process directory. |
| `real.workingDirectory` | Absolute fallback for real mode; takes precedence over `sessionWorkingDirectory`. |
| `real.env` | Optional string-valued additions or overrides for the ACP child and CLI probes. |
| `defaultMode` | Optional native permission mode to apply when starting or continuing a chat, except when resuming after an automatic idle close. If unset, unavailable, or refused, the agent's reported mode remains in effect. |
| `maxAttachmentBytes` | Per-file limit: 256 KiB by default, with a 20 MiB ceiling (30 MiB combined per message). Up to eight files per message. |
| `idleTimeoutMs` | Suspend each ready session independently after 30 idle minutes. Running turns and pending approvals/questions stay active. Set to `0` to disable. |
| `teardownTimeoutMs` | Wait for the previous ACP child to exit before starting the next; defaults to 5,000 ms. On timeout, the request reports busy. |
| `offline.script`, `offline.args` | Optional absolute path and arguments for replacing the bundled protocol fixture. |

## Working in a conversation

- **Parallel conversations.** Existing `acp` launch arguments gain `--process-per-session` in memory. The [official router](https://antigravity.google/docs/ide/extensions/acp/) assigns a worker to each active conversation, even if several share a workspace. Use a current CLI (1.6.1 or newer recommended). Switching does not cancel background turns. Return to a conversation to answer its pending approval or question. The selected conversation is shared across browser tabs. Workers share account quota and can edit the same files; use separate worktrees for conflicting edits.
- **Closing and recovery.** Closing one conversation does not close the others. After the last logical connection closes, the router is stopped. If a close cannot be confirmed, wait for the other sessions to finish and close them before retrying that native ID. End other active sessions before handing one off to a terminal or updating the CLI.

- **Composer shortcuts.** With focus in the input, **↑** recalls the latest user text only if the draft is empty. **Ctrl/⌘+K** opens project history search, and **Ctrl/⌘+;** opens the current project's new-chat action without replacing a session. **Ctrl/⌘+Enter** works like **Enter** (send or queue). These shortcuts do not take over an open command menu or an IME composition.
- **Reuse text and quick options.** Hover over or focus a user message to edit its text again, quote the message or a selection within it, or confirm a resend of a text-only message when ready. Editing inserts into the draft; it never rewrites the conversation. Under a finished answer, single-question single-select option cards send the chosen reply directly on click (or let you type a custom reply); multi-select and multi-question cards provide checkboxes, question tabs, skip, and a final **Submit** action.
- **Session options and commands.** Model, thinking level, and permission mode appear only when the agent offers them for that session; switching models updates the thinking level to whatever default the agent advertises for that model family. Type `/` or open **+** for the commands the agent publishes. Selecting a command fills the composer; it does not send it.
- **Resuming after idle.** The plugin tries to restore the confirmed model and permission mode for the same conversation, without writing the settings to disk. If either setting cannot be restored, the draft stays in the composer. Review the differences and change the settings or choose **Send with current settings**. A Host restart clears the idle settings record.
- **Attachments.** Paste an image or drop files anywhere in the chat. The tray shows remaining capacity, and rejected files are listed with their reasons. Remove one with **×** or clear the batch. Sent user images stay previewable in the current browser page session (kept in memory only and bound to their live submission, never persisted to history). Open an image in the lightbox to browse others in the same draft or reply (←/→), fit at 100%, zoom with the mouse wheel or +/−, and press 0 to reset. **Send** or **Enter** submits the text and remaining attachments together; **Shift+Enter** inserts a newline.
- **Oversized images & HEIC/HEIF.** The browser tries to resize or recompress oversized PNG, JPEG, WebP and BMP files as JPEG. The tray shows the original format and size and the new size. Preview the converted image before sending: transparency and some detail may be lost. Remove it if you prefer to prepare a smaller original. HEIC/HEIF files (`image/heic`, `image/heif`, inferred by extension if the browser omits the MIME type) skip non-native bitmap decoding and are sent directly when within limits. Files that still exceed the per-file (20 MiB) or combined prompt (30 MiB) limit are rejected.
- **Replies, timeline, and activity.** Replies stream as Markdown (requiring standard `~~text~~` for strikethrough so literal single tildes stay plain text), wrap GFM tables in rounded cards with dimensions and one-click TSV **Copy table**, render local `file://` links as compact copyable file pills with inline workspace code and sandboxed HTML preview (decoding binary/base64 payloads with paged text fallback), and support draggable side handles to resize the chat width. **Timeline** has three tabs: **Plan** for the checklist, **Activity** for tool results and subagents, and **Changes** for reported diffs grouped by file. Only completed tools contribute to change totals. These are accumulated edits, not a comparison against Git or the current filesystem. Hovering the plan dock shows the live checklist popover. Resource previews are display-only; the plugin does not fetch their URIs or open host files to fill in missing details.
- **Approvals and questions.** Permission requests and supported questions appear above the composer. Requests from native child sessions announced in the current conversation use the same per-kind approval and question queues as main-session requests; a second waiting request does not replace an earlier one. Requests for unknown sessions are refused instead of shown for approval. For edits, the card numbers reported previews and warns when part of the operation is not shown. Your choice applies to the whole request, and only the currently displayed request can be answered. Rejecting one operation is different from cancelling the turn. The plugin does not auto-approve requests or execute the tools itself.
- **Follow-up messages.** Queue one or more messages in FIFO order while the agent is working. Queued messages stay bound to their conversation across tab switches and send automatically after normal completion of the same turn, even while another tab is foregrounded. Editing pauses automatic sending. Discarding edits keeps the original message on hold for manual review. Cancellation, failure, or reading history in that conversation keeps it from firing automatically.
- **Steering the running turn.** With Antigravity CLI 1.5.0 or newer, the arrow button next to the queue control sends the current draft into the running turn instead of queuing it (ACP steering). The message appears at that point and the agent continues the same logical turn. If that turn has already ended, the draft cannot enter a later turn. Steering is unavailable while an approval or question is waiting; queueing with Enter still works. If the agent rejects a steered prompt, the plugin cancels overlapping prompts and waits for them to finish before accepting new messages. If cancellation times out, the plugin suspends the session instead.
- **Forking.** In a single-workspace session that advertises `session/fork`, create a branch from the current conversation. Forking from a particular reply also requires the Antigravity ACP server to report [CLI 1.5.28 or later](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.28) and supply a message ID for that turn. An unsupported anchored request is rejected, not retried as an ordinary fork.
- **Sending from multiple tabs.** A send targets the conversation shown in the composer. If another tab changes it, the send is rejected instead of going to the new conversation. Repeating the same submission does not start another turn. If a network error leaves delivery uncertain, check the transcript before sending again.
- **Reading while the agent works.** Scroll up without being pulled back to the bottom. The jump button indicates generation, new replies, or a pending confirmation. Inline tool records start folded. Activity summaries count reported tool calls by kind, not distinct files.
- **Needs you.** Select the badge to jump to an approval or question. In a multi-page agent form, **Skip** is available for optional pages only. Required fields and minimum selection counts still apply at submission.
- **Desktop notifications.** In a supported browser, open **Plugins → Antigravity ACP** (or **More → Plugin settings**) and turn on **Enable desktop notifications** under browser preferences, then grant permission. This is off by default. Notifications may show the tool title or question text outside the chat. A successful reply can also trigger a notification while the browser tab is hidden. Change or disable reminders from plugin settings.

## Stored history

Opening the right sidebar or changing the DSH workspace selects the last foreground conversation in that project folder, including a suspended one. Otherwise the sidebar previews only that project's latest saved chat and offers to continue or start a new chat. With no history it offers a new chat. Entry never launches the CLI, sends a prompt, or cancels another project's work. Use the session menu in the header to browse saved conversations in other projects.

Search within the current project to see matching excerpts. Opening a result moves to the first match in the rendered messages; use the arrows or **Alt+↑/↓** to move between matches. Title-only results may have no message matches. Returning to the list retains the filter and scroll position. Pins are stored locally in this browser, not in the native conversation.

The session menu in the header shows one **Chat history** list for the selected workspace. Select a conversation to read its transcript in the same popup, or use a row's menu to delete the DSH-side copy after confirmation. **Back to history list** keeps the selected workspace and returns to the list. Reading history is offline: it neither starts `agy` nor changes the active conversation. When profile storage is available, the plugin keeps up to 100 conversations and 500 messages per conversation. It stores message text and bounded previews, not attachment bytes or approval cards. Without persistent storage, the copy lasts only as long as the plugin instance. Deleting a DSH record does not delete the native Antigravity conversation or Google-held interaction data.

**Continue chat** is available in the preview for a record linked to a native session. Continuation requires agent support and validates the workspace roots. It reopens the native context without resending the saved transcript or sending a new prompt. An already active native session is selected rather than resumed twice.

Starting with Antigravity CLI 1.6.4, newly started `-p` and `--input-format stream-json` runs that have not been resumed interactively are omitted from ACP `session/list`, even when the CLI's `Show Headless Sessions` setting is on; earlier runs are unchanged. This omission does not remove the DSH-side copy, which stays readable and deletable offline, but **Continue chat** cannot validate or reopen such a native session until it reappears. To restore visibility, resume it by exact ID in a local interactive `agy` (for example, `/resume <id>`) and send a turn there, or send a turn in an `agy acp` session, then reopen the plugin's history list.

On Linux, Windows, and macOS (preview), **Continue in terminal** is available from **More** for an idle connected or suspended session (when no other session is active and an absolute CLI path is configured). For an active session, the plugin confirms, closes its connection, and waits for the ACP process to exit; for a suspended session, it generates the command without starting `agy`. The command includes any additional workspace roots (`--add-dir`), uses POSIX syntax on Linux/macOS or PowerShell syntax on Windows, and adds `--no-server` when Antigravity CLI 1.6.0 or later is known. When a custom API or Gateway profile is active, the card warns that keys and custom environment variables are omitted. The card lets you copy the command, optionally copy and open DSH's right-sidebar terminal tab (without injecting or running the command), and select **Resume here** once you finish in the terminal.

The Host permits only one plugin-owned ACP router, including across plugin reloads. Multi-session mode (`--process-per-session`) is enabled only when the installed CLI reports version 1.5.28 or newer (1.6.1 or newer when the Host runs as container PID 1); older or unknown versions fall back to single-session mode and report busy when another conversation is already active. If closing a non-final conversation fails or times out, that native session ID is quarantined (reporting busy on resume) until the final conversation ends and the router process exits. Before starting the router, real mode checks for visible Antigravity CLI processes using `/proc` on Linux, the system `tasklist.exe` on Windows, or `/bin/ps` on macOS. Background `agy` processes such as `agy server` or `agy --hub` also count as active and will make the plugin report busy until stopped. If the check is blocked, missing, or unreadable, no router starts. The scan cannot lock out an independently started client. Do not open the same native session elsewhere while it is live here.

## Runtime panel and plan quota

When the latest response reports exhausted quota and the session offers other models, **Select another model** opens the model picker. The plugin does not switch models or retry your message automatically.

The context ring uses the latest ACP `used` and `size`. Switching models clears the previous reading. You can configure `AGY_CLI_AUTO_COMPACT_OVERRIDE` (tokens, K/M or percent, honored per session by `agy acp` starting in CLI 1.5.32) in plugin settings; with a valid lower threshold, the ring and runtime meter use that threshold as the denominator while keeping the raw ACP window in tooltips and the context detail panel. ACP does not disclose a separate server-default threshold, so the CLI percentage can differ. When `agy acp` compacts silently without sending `compaction_update`, the live transcript also renders an estimated compaction card showing elapsed time for manual `/compact` and the observed `before → after` context drop once the updated `usage_update` arrives (yielding to protocol `compaction_update` whenever the agent emits one).

For 1.5.30+ informational responses that explicitly describe a shared pool, the panel shows a shared-quota notice instead of inventing a balance or reset time. A plan name alone is not enough to identify a pool.

Select the connection-status control to see process readings and the latest quota snapshot. In the UI, only **Refresh** requests new quota data. With real mode enabled, the plugin uses `agy usage --output-format json` (Antigravity CLI 1.5.22 or later; runs in headless backend mode without conversation scanning or summary-database sync starting in CLI 1.6.5) with the configured executable and environment. It does not fall back to running a prompt on older versions. Refresh runs as a short-lived read-only command (`num_turns: 0`) and works even while an Antigravity session is active. The Host merges concurrent reads and enforces a cooldown between CLI runs, even on manual refresh. If the CLI output cannot be recognized, the plugin reports the problem without replacing the last successful snapshot. Restored or failed-refresh data is marked as cached. The output is a quota snapshot, not billing data; ACP context usage is tracked separately.

Antigravity CLI 1.6.2 and later honors the CLI's `useG1Credits` setting in ACP sessions. When enabled, Antigravity may consume AI credits according to that setting; the plugin does not change it, and its quota snapshots are not a billing ledger.

On Antigravity CLI 1.5.31 or later, the agent may also advertise `/usage` in the `/` command menu. Sending `/usage` reports live session context usage, cumulative tokens (including resumed/forked history), and refreshed account quota directly in the chat transcript as a graphical usage card without making a model call; it does not replace or refresh the toolbar's **Refresh** cache.

If the agent reports native child sessions, the panel shows their activity and any cancellation control advertised by the parent. The plugin does not create child sessions or send them prompts. Without native child-session updates, the panel may show launch records from tool calls; a completed launch does not mean the child finished. On Antigravity CLI 1.6.4 and later, local subagent nesting is limited to 5 levels by default (down from 10), so deeper launches can fail; `--remote-agent` sessions keep their previous limits. On CLI 1.6.6 and later, symlinked and Windows-junction workspaces are recognized as in-workspace during `agy acp` approvals (including subagents). Approval cards render hidden control characters, bare carriage returns, tabs, and invisible Unicode format characters as visible escapes.

## Plugin updates

Check the ACP plugin separately from the Antigravity CLI in plugin settings or the connection-status panel. Automatic checks are optional and never install anything. For registry installs, DSH checks its configured registry and offers the compatible, non-deprecated `latest` release. End active sessions before confirming an upgrade. The plugin manager may reload the profile; refresh the page afterwards or restart DSH if requested. If the page disconnects during the upgrade, verify the installed version in DSH's plugin manager before retrying.

Local links, Git copies and other non-registry installs compare against the public npm `latest` version for `dsh-acp-agy` but are never replaced. Update those copies through their original installation method. [Release notes](https://github.com/gehennawu/dsh-acp-agy/releases).

## Scope and terms

The prompt contains your typed text and the attachments you chose. Nonblank text keeps its original whitespace and Unicode characters. The plugin does not inject a system prompt, replay chat history, register a DSH model provider, or expose DSH files, terminals, or tools to Antigravity. It uses its own ACP client identity and does not read login tokens, keyrings, or private quota APIs. The Host routes are owner-only.

[Section 6 of Antigravity's terms][terms] and the [official FAQ][faq] permit running the unmodified runtime through supported interfaces, including third-party ACP UIs and headless CLI use. They prohibit using Antigravity credentials or entitlements directly outside the runtime, modifying or bypassing it, repurposing it as a raw model proxy or inference backend, and sharing, pooling, or reselling individual entitlements across users. Section 6 says violations may suspend Antigravity access, with an appeal path, without affecting the broader Google account. Organization-managed access may be subject to the terms accepted by your administrator. Model choices and usage limits remain subject to Antigravity and the account's plan.

### Risks and license

This project is not affiliated with or endorsed by Google. Real sessions may consume plan quota or incur charges. The plugin is not a sandbox: native `agy` can act with the permissions available to it on the DSH Host. Review permission requests and back up important files. Prompts and attachments may be processed by Google services, and the Host may retain text and bounded tool previews. Do not submit secrets or files you are not authorized to share. Changes to the CLI, ACP, or DSH may break compatibility.

The project's original code and documentation are provided as is under the [MIT License](LICENSE). Third-party dependencies and assets retain their own terms, including [Marked](LICENSES/marked.txt). This license does not grant rights to Google's trademarks or assets.

## Development

Run these commands from this package directory:

```sh
npm ci
npm run build
npm test
```

The build checks the manifest, loader patch, exports, client artifacts and runtime syntax. The tests exercise ACP sessions, history, permissions, quota parsing and rendering with local stand-ins. They do not start the real `agy` or use a Google account. Run `npm run build:markdown` after editing the Markdown renderer to regenerate the client chunk. The bundled Markdown parser's license is in [LICENSES/marked.txt](LICENSES/marked.txt).

[acp]: https://agentclientprotocol.com/
[cli]: https://antigravity.google/docs/cli/acp
[install]: https://antigravity.google/docs/getting-started/#download-and-install
[terms]: https://antigravity.google/terms
[faq]: https://antigravity.google/docs/faq#can-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-account
