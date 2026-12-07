# Antigravity CLI (`agy`) on Linux: install path, terminal sandbox, and ACP scope

Research note for the `dsh-acp-agy` sidebar plugin. Snapshot taken 2026-11-27 from
official Google Antigravity docs, the official `antigravity-cli` repository, the
official installer script, and one read-only inspection of this machine. No
`agy` process was started, no DSH/profile state was changed, and no credentials
were read.

The symptom this note exists for:

```
fork/exec /path/to/agy: operation not permitted
```

reported for *every* command the agent ran (including `grep` and `node`), never
just for one tool.

## 1. Install location on Linux

The official Linux/macOS installer is a shell script:

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

([README](https://github.com/google-antigravity/antigravity-cli#installation))

The script's constants are the authoritative statement of where the binary goes:

```bash
TARGET_DIR="$HOME/.local/bin"
BINARY_PATH="$TARGET_DIR/agy"
```

([install.sh](https://antigravity.google/cli/install.sh))

So the documented default is **`$HOME/.local/bin/agy`**, with `-d/--dir <path>`
as the override. The binary in the inspected environment was a stripped,
dynamically linked x86-64 ELF (verified with `file`; not executed).

Two post-install details from the same script/docs:

- The script ends by running `"$BINARY_PATH" install`, which is what writes the
  shell `PATH` changes and legacy `agy`/`antigravity` aliases. The
  `--skip-aliases` and `--skip-path` flags suppress those shell-profile edits
  ([Authentication / installation flags](https://antigravity.google/docs/install/)).
- If the binary already exists the script only prints a notice and exits 0; the
  CLI self-updates in the background. That is why a locally present
   `$HOME/.local/bin/agy` may be newer than an installer run suggests.

## 2. Terminal sandbox: what it is on Linux

Official description ([Terminal sandbox](https://antigravity.google/docs/sandbox)):

> The sandbox is built on native operating system primitives, so there are no
> virtual machines or Docker images to manage and no startup delay: **Linux —
> Namespaces** — kernel namespaces isolate the filesystem, hide host processes,
> and cut off networking.

The sandbox is not always on; it follows the permission preset (App presets
below; the CLI keys underneath are the equivalent switches):

| Preset / mode | Sandbox | Command behavior |
| --- | --- | --- |
| Request Review (`toolPermission: "request-review"`) | off | every command asks |
| Default | on | sandboxed commands run; commands needing host/network ask |
| Auto (`agentMode: auto`, `--mode=auto`) | on | sandboxed by default; commands that must leave the sandbox are reviewed automatically |
| Turbo / `always-proceed` | off | run unprompted |

Sources: [permissions](https://antigravity.google/docs/permissions),
[sandbox presets](https://antigravity.google/docs/sandbox).

Relevant keys and flags:

- `~/.gemini/antigravity-cli/settings.json`: `agentMode` (default `"auto"` where
  available since v1.5.7, otherwise `""` = `default`), `enableTerminalSandbox`
  (default `false`), `toolPermission` (default `"request-review"`).
- `agy --sandbox` forces the sandbox on for the session; `agy --mode=auto`
  enables it implicitly.
- `auto` **requires the terminal sandbox**; where Auto is not available the CLI
  runs in `default` mode and hides Auto from `Shift+Tab` and `/config`.

Sources: [CLI commands reference](https://antigravity.google/docs/cli/reference),
[modes](https://antigravity.google/docs/cli/modes).

### Documented fallback when the sandbox cannot run

Google documents the container case explicitly (v1.4.4+):

> ... if the sandbox isn't available on your machine (for example, on Windows 10,
> earlier Windows 11 builds, or **Linux hosts and some containers that block
> unprivileged user namespaces**): `enableTerminalSandbox` and `--sandbox` have
> no effect; `proceed-in-sandbox` behaves like `request-review`; `auto` mode isn't
> offered; `/config` hides Sandbox Mode.

([If the sandbox isn't available](https://antigravity.google/docs/sandbox#if-the-sandbox-isnt-available))

`--sandbox` is likewise documented as "in v1.4.4+, no effect if the sandbox
isn't available on your machine"
([reference](https://antigravity.google/docs/cli/reference#command-line-flags)).

## 3. The exact error: `fork/exec …: operation not permitted`

### 3.1 First-party precedent (exact string, older version)

The Google Codelab *Practical Harness Engineering with Google Antigravity*
(updated 2026-11-07, tested against **Antigravity CLI 1.5.1**) says, in the
containers section:

> Inside a standard Docker container, skip `--sandbox` and
> `enableTerminalSandbox`. Docker blocks the user namespaces the built-in
> sandbox needs, and **in Antigravity CLI 1.5.1 every command then fails with
> `fork/exec ... operation not permitted`**. The container is already your
> boundary.

([codelab](https://codelabs.developers.google.com/harness-engineering-antigravity),
section "Containers / Virtualization")

That is the same message shape, the same failing scope ("every command"), and
the same root cause named by the vendor: user-namespace creation is refused, so
the sandbox bootstrap process cannot be forked, and the error is reported for
the bootstrap binary rather than for the command the user asked for — the path
in the message is the sandbox launcher (the `agy` binary itself), not `grep` or
`node`.

**Version caveat:** the codelab is about 1.5.1. Changelog entries after it claim
the fallback was hardened:

- 1.4.1 — fixed commands failing to start on hosts without terminal-sandbox support.
- 1.4.3 — "Fixed the CLI offering options that need the terminal sandbox on systems
  where it can't run, such as Linux systems that block unprivileged user namespaces".
- 1.5.6 — fixed "duplicate approval prompts and sandbox errors for organizations that
  enforce sandbox mode on machines without an OS sandbox, such as ... Linux with user
  namespaces disabled".

([CHANGELOG.md](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md))

So the codelab alone does **not** prove that a current 1.5.x install still emits
this error. It proves the mechanism and the failure mode; attribution to the
installed version has to be confirmed from that version's logs (section 6).

### 3.2 Why "even grep/node" is consistent

In this setup the agent's shell commands run inside `agy`'s own process:
`terminal` is a *client* capability in ACP, and this plugin advertises none
(section 4.1). Nothing can run until the sandbox wrapper process exists; if the
wrapper cannot be created, the error is identical for `grep`, `node` or anything
else, and always names the wrapper binary. `grep`/`node` are not special: they
are the first things that failed, not the cause.

### 3.3 What this machine shows (local evidence, carefully qualified)

Read-only observations from this container (a diagnostic shell, not the ACP
repro):

| Fact | Value | How |
| --- | --- | --- |
| Binary | ELF x86-64, mode `-rwxr-xr-x` | `file`, `ls -l` |
| Mount of `/workspace` | `zfuse.zfsv3`, `rw,nosuid,nodev,relatime`, **not `noexec`** | `findmnt` |
| Exec of a binary on that mount | succeeds (`cp /bin/true … && ./true` → exit 0) | probe |
| Effective capabilities | `CapEff: 0000000000000000` | `/proc/self/status` |
| `NoNewPrivs` | `1` | `/proc/self/status` |
| Seccomp | mode `2`, `Seccomp_filters: 1` | `/proc/self/status` |
| AppArmor | `docker-default (enforce)` | `/proc/self/attr/current` |
| `/proc/sys/kernel/unprivileged_userns_clone` | `1` (i.e. "allowed") | sysctl |
| `unshare -U true` | `unshare failed: Operation not permitted` | `unshare` |
| `unshare -m true` | `unshare failed: Operation not permitted` | `unshare` |
| raw `unshare(CLONE_NEWUSER)` via libc | `-1 EPERM` | `ctypes` |

Two things follow:

1. **Not a filesystem/`noexec` problem.** Executables on the workspace mount run
   normally; a missing `+x` bit or `noexec` would give `EACCES`/"permission
   denied", not `EPERM`, and `exec` would fail for the probe too.
2. **Namespace creation is refused while the static signal says it is allowed.**
   `unprivileged_userns_clone` reads `1`, but the syscall path (`unshare`,
   `clone` with `CLONE_NEW*`) returns `EPERM`. That is the classic
   difference between a sysctl and effective permissions. Docker documents how
   its default seccomp profile can restrict namespace creation; the probe does
   not identify the exact enforcing layer here:
   "`clone` — Deny cloning new namespaces. Also gated by `CAP_SYS_ADMIN` for
   `CLONE_*` flags..." and "`unshare` — Deny cloning new namespaces for processes"
   ([Docker seccomp](https://docs.docker.com/engine/security/seccomp/)).

The diagnostic shell printed `landlock-run: partial enforcement (older Landlock
ABI)`. That warning is not an explanation for the ACP failure; the diagnostic
shell and the live ACP command runner may see different policies. The namespace
probe does not identify which host policy denied the syscall or prove that the
same denial caused the sidebar error.

### 3.4 Session mode matters more than the environment

Local `agy` logs (`~/.gemini/antigravity-cli/log/acp-server-*.log`, read-only)
show the version and the mode history of the sidebar session:

```
Language server version: 1.5.18
agentInfo: {"name":"Antigravity ACP Server","version":"1.5.18"}
I1127 07:39:14 modes.go:79] Session d05ebe26-… mode set to accept-edits
I1127 07:57:40 modes.go:79] Session d05ebe26-… mode set to auto
```

This is the link between the two facts above: `accept-edits` does not turn the
terminal sandbox on (`enableTerminalSandbox` stays at its `false` default), so
commands run outside it after approval; `auto` is documented as enabling the
sandbox and running commands inside the namespaced boundary. Switching the
session to `auto` at 07:57:40 makes the sandboxed path relevant, but does not
establish that this particular error occurred in that session or mode. No
`sandbox unavailable` / `EPERM` line was found in those logs, which is itself a
limit of this note (section 8) — the tool-level error is returned over ACP
rather than logged at this verbosity.

## 4. ACP scope: what `agy acp` covers

`agy acp` starts an ACP server: JSON-RPC over `stdin`/`stdout`, **protocol
version 1**, identifying itself as `Antigravity ACP Server`
([ACP docs](https://antigravity.google/docs/cli/acp),
[other editors](https://antigravity.google/docs/ide/extensions/acp#other-clients)).
The editor launches it as a subprocess; the agent, tools, settings, and
credentials come from the CLI, so the agent behaves as it does in the terminal.

### 4.1 Advertised capabilities (from this install's own `initialize` response)

Captured verbatim from `acp-server-20261127_073854-41180.log` (capability
metadata only):

```json
{"protocolVersion":1,
 "agentCapabilities":{
   "loadSession":true,"load_session":true,
   "promptCapabilities":{"image":true,"audio":false,"embeddedContext":true},
   "sessionCapabilities":{"resume":{},"close":{},"load":{},"list":{},"additionalDirectories":{}},
   "session_capabilities":{"resume":{},"close":{},"load":{},"list":{},"additionalDirectories":{}},
   "auth":{"logout":{}},
   "_meta":{"antigravity":{"tier":true,"systemPrompt":{"append":true}}}},
 "agentInfo":{"name":"Antigravity ACP Server","version":"1.5.18"},
 "authMethods":[
   {"id":"oauth-personal","name":"Log in with Google"},
   {"id":"oauth-business","name":"Log in with Gemini Enterprise"},
   {"id":"gemini-api-key","name":"Gemini API key"},
   {"id":"agent-platform","name":"Gemini Enterprise Agent Platform"}]}
```

Note what these are: **agent** capabilities. `terminal` and `fs` are *client*
capabilities in ACP; an agent may use them only when the client advertises them
([ACP tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls)). A
chat client such as this plugin provides neither, so the agent's shell commands
run inside `agy`'s own process, and the sandbox (not the editor) is what
executes them. An ACP client therefore cannot "take over" command execution to
sidestep the sandbox; it can only approve or deny.

### 4.2 Sessions, modes, options

- Session modes exposed to clients: `default`, `accept-edits`, `plan`
  (since ACP support landed in 1.5.0) and `auto` (added to `agy acp` in
  **1.5.4**, "wherever the CLI itself offers Auto mode").
- Two picker options per session: **Model** and **Thinking level**
  (`Low`/`Medium`/`High`/`Extra`/`Max`), each session keeping its own values.
  This matches the plugin's `model` / `thought_level` / `mode` config options;
  mode is the third, session-level switch.
- `session/load`, `resume`, `list`, `close` are supported, and `session/load`
  restores without replaying history; `additionalDirectories` covers multi-root
  workspaces.
- Slash commands, questions/elicitation, images/embedded resources, steering
  (prompt while a turn runs), and cancel are surfaced per the ACP docs.

Sources: [Models and thinking level](https://antigravity.google/docs/ide/extensions/acp#models-and-thinking-level),
[Sessions](https://antigravity.google/docs/ide/extensions/acp#sessions),
[CHANGELOG](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md).

### 4.3 Permissions in ACP

> When the agent wants to run a command or change a file, the client shows a
> permission request with **Allow** and **Deny** options. Your permission rules
> still apply: actions that your rules already allow or deny don't prompt.

([Permissions](https://antigravity.google/docs/ide/extensions/acp#permissions))

Protocol-wise this is the standard ACP `session/request_permission` round trip
with `allow_once` / `allow_always` / `reject_once` / `reject_always` options; the
agent owns remembered decisions, and a client must not treat an unrecognized
outcome as approval
([ACP tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls#requesting-permission)).

The documented escape hatch is `--dangerously-skip-permissions` ("Auto-approve
all tool permission requests"), with the explicit warning to use it "only ...
in a sandboxed or disposable environment". It is a permission bypass, not a
sandbox fix, and it does not remove the namespace requirement.

### 4.4 Flags that matter to a client

From [Flags](https://antigravity.google/docs/ide/extensions/acp#flags):

| Flag | Effect |
| --- | --- |
| `--sandbox` | run with terminal-sandbox restrictions; no effect if unavailable (v1.4.4+) |
| `--dangerously-skip-permissions` | auto-approve every permission request (bypass) |
| `--process-per-session` | serve each session from its own worker process (an extra spawn surface; required for editor-configured HTTP MCP servers) |
| `--agent` | pick the agent for ACP sessions |
| `--add-dir` | extra workspace roots (repeatable) |
| `--ide-mcp-port` | expose the editor's MCP tools (needs `nc` on `PATH`) |
| `--login` | paste-a-code sign-in, then exit (SSH-friendly) |
| `--log-file` | ACP server log path |
| `--disable-telemetry` | per-server telemetry off |

`--log-file` matters for diagnosis: the default log is
`~/.gemini/antigravity-cli/log/acp-*.log`.

## 5. Consequences for the DSH sidebar plugin

- **The plugin cannot fix this from the client side.** In this client setup,
  command execution is the agent's own; DSH is only the ACP client. Changing the
  plugin's spawn command (to `grep`, `node`, …) cannot help, because the failure
  is inside `agy`'s sandbox bootstrap before any command runs.
- **Mode is the lever.** `auto` (and any `--sandbox` launch) turns the failing
  path on; `default` / `accept-edits` / `plan` do not use the sandbox and run
  commands outside it, with approval.
- **Approval must stay real.** If the client auto-approves every
  `session/request_permission`, the "scoped review" is gone. The plugin should
  render Allow/Deny (and, if it offers them, the remembered variants) and must
  not silently answer them.
- **Hard boundary unchanged:** this must not become a reason to register `agy`
  as a DSH model provider or to run tools through DSH on its behalf (see
  `AGENTS.md`).

## 6. Workaround with scoped review (not a permission bypass)

The codelab's own advice for containers is: skip `--sandbox` and
`enableTerminalSandbox`; "the container is already your boundary". That is a
*safety downgrade with an explicit, per-command review layer*, not a bypass.

Concretely:

1. **Keep the sandbox off, deliberately.**
   - Do not pass `--sandbox` in `agy acp` args.
   - Keep `"enableTerminalSandbox": false` in
     `~/.gemini/antigravity-cli/settings.json` (default).
   - Keep `agentMode` at `""`/`default` or `accept-edits`, and select a
     non-`auto` session mode for ACP sessions. `auto` is the mode that requires
     the sandbox.
2. **Keep `toolPermission: "request-review"`** (the default) so every command,
   write, URL read and MCP call is either covered by an explicit allow rule or
   prompts. Add narrow rules rather than turning review off, e.g.
    `command(git status)`, `command(npm test)`, `read_file(/path/to/project)`.
3. **Do not add `--dangerously-skip-permissions`.** It removes the review step
   and does not make the namespace problem go away.
4. **Accept the residual risk explicitly:** with the sandbox off, agent commands
   run with the access available to the ACP process in the container. Do not
   assume DSH's Bash-tool workspace policy applies to commands run by ACP.
5. **Verify per-command review works in the GUI**: a command the agent wants to
   run must surface as an Allow/Deny card. If the DSH client answers these
   automatically, step 2 is not actually in force.

## 7. Verification checklist

Run these outside the agent (a human terminal), not as part of plugin code:

1. `agy --version` (this install logged `1.5.18`).
2. `grep -i 'mode set to' ~/.gemini/antigravity-cli/log/acp-*.log` — confirm the
   session is not in `auto` when the failure appears.
3. `cat /proc/self/status | grep -E 'CapEff|NoNewPrivs|Seccomp'` in the same
   environment that spawns `agy`; `CapEff: 0` + seccomp mode 2 is the container
   shape.
4. `unshare -U true` — `Operation not permitted` confirms namespace creation is
   blocked (whereas `/proc/sys/kernel/unprivileged_userns_clone` may still read
   `1`).
5. Record `Seccomp_filters` and the AppArmor profile
   (`docker-default (enforce)` here) to show *which* policy blocks it.
6. For a sandbox-on repro, `agy --sandbox -p 'true'` is the command that should
   print `fork/exec …: operation not permitted`; the same command without
   `--sandbox` should run. (Only a human should run these; they start the agent.)

## 8. Limits of this note

- The exact-string first-party evidence (`fork/exec … operation not permitted`)
  is from **1.5.1**; this machine logs **1.5.18**. Google's own changelog claims
  graceful fallback in 1.4.1/1.4.3/1.5.6, so "1.5.18 also does this" is a
  hypothesis supported by the environment and the mode switch, not an
  independently documented fact. The decisive evidence would be one sandboxed
  repro plus the version, which this task deliberately did not run.
- The local mode history (`accept-edits` → `auto` at 07:57:40) is from the ACP
  server log, but identifying which ACP prompt produced the user-visible error
  needs the DSH-side process/session metadata, which was out of scope here.
- The ACP capability block is one install's `initialize` response; treat it as a
  snapshot, not a spec guarantee.
- Google's docs are versioned product docs; `docs/*` pages change with releases.
  Re-check the sandbox fallback section before quoting it in code comments.

## 9. Sources

Official Google Antigravity:

- Terminal sandbox — https://antigravity.google/docs/sandbox
- Agent permissions — https://antigravity.google/docs/permissions
- CLI commands / flags / settings keys — https://antigravity.google/docs/cli/reference
- Execution modes — https://antigravity.google/docs/cli/modes
- ACP overview — https://antigravity.google/docs/cli/acp
- ACP with editors (flags, permissions, sessions) — https://antigravity.google/docs/ide/extensions/acp
- Authentication and installation flags — https://antigravity.google/docs/install
- Installer source — https://antigravity.google/cli/install.sh
- Google Codelab, *Practical Harness Engineering with Google Antigravity* (containers section; tested on 1.5.1) — https://codelabs.developers.google.com/harness-engineering-antigravity
- Repository and changelog — https://github.com/google-antigravity/antigravity-cli and https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md

Third-party, for the protocol/container mechanics:

- Agent Client Protocol, tool calls and `session/request_permission` — https://agentclientprotocol.com/protocol/v1/tool-calls
- Docker default seccomp profile (`clone`/`unshare` gated on `CAP_SYS_ADMIN`) — https://docs.docker.com/engine/security/seccomp/

Local, read-only:

- `~/.gemini/antigravity-cli/log/acp-server-*.log` (version, mode changes,
  `initialize` response)
- `/proc/self/status`, `/proc/self/attr/current`, `findmnt`, `unshare`,
  `file "$HOME/.local/bin/agy"`
