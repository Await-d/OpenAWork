# OpenAWork CLI (`oaw`)

`oaw` is a terminal AI coding agent. You give it a task; it reads your repository, edits
files, runs commands, and reports back — all from the terminal you already have open.

This directory is the operator-facing documentation set. It assumes you have the binary
installed and want to point it at infrastructure you control. For the gateway-specific
material, read [`gateway.md`](./gateway.md); for the failure modes we actually hit during
development, read [`troubleshooting.md`](./troubleshooting.md).

---

## The three forms

The same binary ships three surfaces. Pick the one that matches how you work.

### 1. TUI — the interactive terminal UI (default)

```bash
oaw
```

No arguments starts the full-screen terminal UI: a prompt box, a scrollback pane, and a
status line. You can also hand it an opening prompt:

```bash
oaw "fix the failing test in src/parser.rs"
oaw --worktree=feat "add pagination to the /users endpoint"
```

Useful TUI flags (all verified against `oaw --help`):

| Flag | Effect |
|---|---|
| `--minimal` | Scrollback-native rendering: finished blocks go into your terminal's own scrollback instead of the alternate screen |
| `--fullscreen` | Force the fullscreen TUI for this session, overriding `[ui] screen_mode = "minimal"` |
| `--no-alt-screen` | Run inline instead of using the alternate screen |
| `-m, --model <MODEL>` | Model ID to use |
| `--always-approve` | Auto-approve all tool executions |
| `--permission-mode <MODE>` | `default`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`, `plan` |
| `-c, --continue` | Continue the most recent session for the current directory |
| `-r, --resume [<ID_OR_TITLE>]` | Resume a specific session |

### 2. Headless single-turn — `-p`

```bash
oaw -p "summarize the last commit"
oaw -p "list every TODO in src/" --output-format json
```

`-p` is short for `--single` (its alias is `--print`; it is **not** `--prompt`). It runs one
turn, prints the answer to stdout, and exits. This is the form to use from scripts and CI.

Notes:

- `--prompt-file <PATH>` and `--prompt-json <JSON>` are the file- and content-block-shaped
  variants of the same thing.
- `--output-format` accepts `plain` (default), `json`, `streaming-json` (NDJSON, one ACP
  session update per line) and `streaming-messages-json` (NDJSON in the Anthropic Messages
  API wire format).
- `--max-turns <N>` caps the agent loop; `--json-schema <SCHEMA>` constrains the output.
- A bare positional prompt (`oaw "..."`) is **not** headless — it starts the TUI with that
  opening prompt. Passing both a positional prompt and `-p` is a conflict error.

### 3. ACP — Agent Client Protocol over stdio

```bash
oaw agent stdio
```

Speaks the [Agent Client Protocol](https://github.com/zed-industries/agent-client-protocol)
on stdin/stdout. This is what editor integrations and the SDKs drive; it starts no UI and
writes nothing but protocol frames to stdout. Related subcommands: `oaw agent headless`
(WebSocket relay) and `oaw agent serve` (WebSocket server).

---

## Install

Two installers live in this directory: [`install.sh`](../install.sh) for Linux and macOS,
[`install.ps1`](../install.ps1) for Windows. Both are idempotent — re-running upgrades in
place — and both accept a specific version.

**Linux / macOS**

```bash
sh install.sh                       # latest release
sh install.sh --version v1.0.45     # a specific tag
```

**Windows (PowerShell 5.1+)**

```powershell
.\install.ps1                       # latest release
.\install.ps1 -Version v1.0.45      # a specific tag
```

Both install to `~/.local/bin` (Windows: `$HOME\.local\bin`), falling back to `~/bin`
(`$HOME\bin`), and print the exact PATH line to add when the directory is not already on
`PATH`. Override the location with `OAW_INSTALL_DIR` and the download source with
`OAW_RELEASE_BASE_URL`.

If the release publishes a `.sha256` sidecar, the installer verifies it and refuses to
install on a mismatch. If no sidecar exists, it warns and proceeds.

> **Both mechanisms share one target.** `oaw update` (the built-in updater) writes the new
> binary over the one you are actually running, so an `install.sh` install at
> `~/.local/bin/oaw` is upgraded in place. When that directory is not writable it falls
> back to the managed layout at `~/.oaw/bin/oaw`. Both download from this repository's
> GitHub Releases (`oaw-<version>-<os>-<arch>`), so the two paths stay interchangeable.

**Build from source** (requires the Rust toolchain pinned in `../rust-toolchain.toml`):

```bash
cargo build --release -p xai-grok-pager-bin
# binary lands at target/release/oaw
```

A build without `GROK_VERSION=<x.y.z>` is treated as a source build
(`xai_grok_version::IS_DEV_BUILD`), which turns off the folder-trust prompt and marks
telemetry as dev. The release pipeline always injects it. `oaw update` works on source
builds too — it resolves versions from this repository's GitHub Releases, the same place
`install.sh` reads.

---

## First run

```bash
oaw --version      # oaw 1.0.45 (dfac810803f4)
oaw doctor         # checks terminal, clipboard, colour and input support
oaw inspect        # shows the configuration discovered for this directory
```

Then authenticate, unless you are pointing at your own gateway with an API key:

```bash
oaw login                 # browser/OAuth flow
oaw login --device-auth   # device-code flow, for headless or remote machines
oaw logout                # clear cached credentials
```

With an API-key gateway you usually skip `oaw login` entirely and set the key on the model
entry (see [`gateway.md`](./gateway.md)).

Confirm which gateway you are talking to before you debug anything else:

```bash
oaw gateway status
```

---

## Where configuration lives

| Path | What it holds |
|---|---|
| `~/.oaw/config.toml` | Your user config. This is the file you normally edit. |
| `~/.oaw/` | Home directory for everything else: `bin/`, `downloads/`, `auth.json`, session state, logs |
| `/etc/oaw/managed_config.toml` | System-wide managed config (Unix only). Merged *under* your user config |
| `/etc/oaw/requirements.toml` | System-wide pinned requirements (Unix only). Wins over everything |

The home directory is `<home>/.oaw` unless overridden. On Unix `/etc/oaw` is used verbatim;
Windows has no equivalent system directory.

### Environment variables

Every first-party setting reads `OAW_<SUFFIX>` first and falls back to the legacy
`GROK_<SUFFIX>`. The fallback exists for transition; prefer `OAW_*` in new automation.

| Variable | Meaning |
|---|---|
| `OAW_HOME` | Override the `~/.oaw` home directory |
| `OAW_CONFIG` | Inline TOML overlay, merged over the on-disk config |
| `OAW_CONFIG_PATH` | Path to a TOML overlay file |
| `OAW_CLI_CHAT_PROXY_BASE_URL` | cli-chat-proxy base URL (also the default inference base) |
| `OAW_MODELS_BASE_URL` | Inference base URL for a custom gateway |
| `OAW_MODELS_LIST_URL` | Full URL for the model list (`GET`); defaults to `{models_base_url}/models` |
| `OAW_DEPLOYMENT_KEY` | Enterprise deployment management key |
| `XAI_API_KEY` | API key read by the public xAI API path. **No `OAW_` prefix** — this is the upstream vendor's variable |

`OAW_HOME=` (empty) counts as unset and falls back to `~/.oaw`; an empty `OAW_CONFIG` is
likewise ignored.

The full set of gateway-related variables is in [`gateway.md`](./gateway.md).

---

## Command map

The subcommands you will reach for most:

| Command | Purpose |
|---|---|
| `oaw gateway status` | Effective gateway values, each with the source it came from |
| `oaw gateway models` | Probe `GET {models_list_url}` without starting the agent |
| `oaw models` | List the models the agent will offer (goes through the agent) |
| `oaw inspect` | Dump the configuration discovered for the current directory |
| `oaw doctor` | Terminal / clipboard / colour / input diagnostics |
| `oaw sessions` | `list`, `search`, `delete` — session history |
| `oaw export` | Export a session transcript as Markdown |
| `oaw usage` | Persisted token and cost usage for a session |
| `oaw mcp` | Manage MCP server configurations |
| `oaw plugin` | Manage plugins and marketplace sources |
| `oaw memory` | Manage cross-session memory |
| `oaw worktree` | Manage git worktrees |
| `oaw completions <SHELL>` | Emit completions for `bash`, `zsh`, `fish`, `elvish`, `powershell` |
| `oaw update` | Check for updates, or install a specific version |

Run any of them with `--help` for the exact flags; this table is a map, not a reference.

---

## Scope of this directory

These docs describe `oaw` as this repository ships it. Two things worth knowing:

- `cli/` is a vendored fork of an upstream Rust CLI. [`../UPSTREAM.md`](../UPSTREAM.md)
  records what diverges from upstream and how to sync. Read it before changing anything
  under `crates/`.
- This directory intentionally does **not** document the parent project. For that, see the
  repository root.
