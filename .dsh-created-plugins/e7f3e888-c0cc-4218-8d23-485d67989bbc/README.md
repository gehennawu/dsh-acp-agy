# Antigravity Chat for DSH Web

An unofficial, single-user chat panel for Antigravity. It connects DSH Web to the native `agy acp` process over the [Agent Client Protocol][acp]. Use it to chat with Antigravity, review its work and permission requests, or resume a native conversation without leaving DSH Web. It does not add Antigravity to DSH's model picker.

## Installation

In DSH Web, open **Plugins → Add plugin** and enter `dsh-acp-agy@0.1.0`. For a source checkout, select this package directory, not the repository root. The bundled configuration defaults to offline mode.

## Start a chat

1. Open **Antigravity** in the left sidebar to use the main area, or open it from the right sidebar's **+** menu to keep your DSH conversation visible. Both entries share the same Antigravity session. Opening a panel does not start a session.
2. Choose a registered workspace and select **Start session**. If the agent supports multiple roots, you can include other registered workspaces. The plugin stops rather than silently dropping requested roots when that capability is unavailable.
3. Type a message and press **Enter** to send or **Shift+Enter** for a newline. Use **+ → Add attachment**, drag a file into the composer, or paste an image. Attachments require the corresponding agent capability and are rejected if unsupported.
4. To stop a response, select **Cancel turn**. Use **More → End session** to close the connection.

The default mode uses the bundled offline stand-in. It shows scripted replies and approval requests without a Google account or a model call. Configure the official CLI to use a real session.

## Configuration

In DSH Web, open **Plugins → Antigravity Chat** and find **Antigravity connection** on the plugin's detail page. Set the CLI executable, idle timeout, and per-file attachment limit. On Linux, **Save and enable CLI** switches the plugin to real Antigravity; the settings page does not offer a stand-in mode switch. End any active session and wait for the child to exit before saving.

Leave the executable field blank to search the official install directory, then the DSH Host's `PATH`, when you check the path or save real mode. Enter a full path to check a specific `agy` executable instead. Discovery checks the file, not its authenticity or version, and does not run it. Install the [official Antigravity CLI][install] and sign in from a terminal on the **DSH Host**, not necessarily the computer running your browser. Use the detected executable or enter its path. Discovery supports Linux, macOS and Windows, but real sessions still require the Linux process-safety check. Saving settings does not start a session; start it explicitly in the sidebar.

For advanced settings or profiles without a config editor, use the `dsh-acp-agy:antigravity-chat` loader row. The [bundled defaults](cordis.patch.yml) leave real mode disabled:

```yaml
config:
  mode: real
  real:
    enabled: true
    command: /absolute/path/to/agy
    args: ['acp']
```

Initial setup does not install the CLI or sign in for you. Real mode requires both `real.enabled: true` and a configured `real.command`. Keep the absolute executable path for terminal handoff and quota reads.

In **CLI updates**, click **Check for updates** for the saved CLI. If a newer version is found, end any active Antigravity sessions before clicking **Update to …**. Merely opening or saving settings does not check or install updates.

| Setting | Effect |
| --- | --- |
| `sessionWorkingDirectory` | Absolute fallback project directory. Without a configured fallback, the plugin uses the DSH process directory. |
| `real.workingDirectory` | Absolute fallback for real mode; takes precedence over `sessionWorkingDirectory`. |
| `real.env` | Optional string-valued additions or overrides for the ACP child and CLI probes. |
| `defaultMode` | Optional native permission mode to apply when starting or continuing a chat, except when resuming after an automatic idle close. If unset, unavailable, or refused, the agent's reported mode remains in effect. |
| `maxAttachmentBytes` | Per-file limit: 256 KiB by default, with a 4 MiB ceiling. Up to eight files per message. |
| `idleTimeoutMs` | Close an idle ACP connection after 30 minutes by default. Set to `0` to disable idle closing. |
| `teardownTimeoutMs` | Wait for the previous ACP child to exit before starting the next; defaults to 5,000 ms. On timeout, the request reports busy. |
| `offline.script`, `offline.args` | Optional absolute path and arguments for replacing the bundled protocol fixture. |

## Working in a conversation

- **Session options and commands.** Model, thinking level, and permission mode appear only when the agent offers them for that session. Type `/` or open **+** for the commands the agent publishes. Selecting a command fills the composer; it does not send it.
- **Resuming after idle.** The plugin tries to restore the confirmed model and permission mode for the same conversation, without writing the settings to disk. If either setting cannot be restored, the draft stays in the composer. Review the differences and change the settings or choose **Send with current settings**. A Host restart clears the idle settings record.
- **Image drafts.** Paste an image to see it inside the composer before sending. Select the thumbnail to preview it, or use its upper-right **×** to remove just that image. **Send** or **Enter** submits the text and remaining attachments together; **Shift+Enter** inserts a newline.
- **Replies and activity.** Replies stream as Markdown. Open the activity group to inspect reasoning, tool results, and file diffs reported by the agent. Checklist progress can appear above the composer while a turn runs. Resource previews are display-only; the plugin does not fetch their URIs or open host files to fill in missing details.
- **Approvals and questions.** Permission requests and supported questions appear above the composer. For edits, the card numbers reported previews and warns when part of the operation is not shown. Your choice applies to the whole request, and only the currently displayed request can be answered. Rejecting one operation is different from cancelling the turn. The plugin does not auto-approve requests or execute the tools itself.
- **Follow-up messages.** Queue one message while the agent is working. A queued message is sent after normal completion of the same turn in the same conversation. You can edit or undo it. Cancellation, failure, or switching conversations keeps it from firing automatically.
- **Sending from multiple tabs.** A send targets the conversation shown in the composer. If another tab changes it, the send is rejected instead of going to the new conversation. Repeating the same submission does not start another turn. If a network error leaves delivery uncertain, check the transcript before sending again.
- **Narrow panels.** Project and session selection switch to a single-column layout on narrow screens. When you scroll up to review earlier messages, new output does not pull you back to the bottom.

## Stored history

The project picker shows one **Chat history** list for the selected workspace. Select a conversation to read its transcript in the same popup. **Back to history list** keeps the selected workspace and returns to the list. **More → History** can also search the DSH-side copy while disconnected. Reading it is offline: it neither starts `agy` nor changes the active conversation. When profile storage is available, the plugin keeps up to 100 conversations and 500 messages per conversation. It stores message text and bounded previews, not attachment bytes or approval cards. Without persistent storage, the copy lasts only as long as the plugin instance. Deleting a DSH record does not delete the native Antigravity conversation or Google-held interaction data.

**Continue chat** is available in the preview for a record linked to a native session. Continuation requires agent support and validates the workspace roots. It reopens the native context without resending the saved transcript or sending a new prompt. Exit other Antigravity clients running on the same Host before starting or continuing a session. If a session is already open in this plugin, switching requires confirmation first.

**More → Continue in terminal** is available for an idle connected session with an absolute CLI path. After confirmation, the plugin closes its connection, waits for the ACP process to exit, and displays a command you can copy and run yourself. It does not open a terminal or run the command.

The Host allows only one plugin-owned Antigravity process at a time, including across plugin reloads. In real mode it also checks for visible, running `agy` processes before starting one; if the Linux process check is unavailable it refuses to start. This is a local check, not a lock around a terminal or remote client launched independently. Do not open the same native session elsewhere while it is live here.

## Runtime panel and plan quota

Select the connection-status control to see process readings and the latest quota snapshot. In the UI, only **Refresh** requests new quota data. With real mode enabled, the plugin uses `agy usage --output-format json` (Antigravity CLI 1.5.22 or later) with the configured executable and environment. It does not fall back to running a prompt on older versions. Refresh runs as a short-lived read-only command (`num_turns: 0`) and works even while an Antigravity session is active. The Host merges concurrent reads and enforces a cooldown between CLI runs, even on manual refresh. If the CLI output cannot be recognized, the plugin reports the problem without replacing the last successful snapshot. Restored or failed-refresh data is marked as cached. The output is a quota snapshot, not billing data; ACP context usage is tracked separately.

If the agent reports native child sessions, the panel shows their activity and any cancellation control advertised by the parent. The plugin does not create child sessions or send them prompts. Without native child-session updates, the panel may show launch records from tool calls; a completed launch does not mean the child finished.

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
