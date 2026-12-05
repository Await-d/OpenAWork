# Troubleshooting

Every entry here is a failure that actually happened while wiring `oaw` up to a
self-hosted gateway. They are ordered roughly by how often they bite.

If you have not already, run this first — it answers "which host am I even talking to, and
which protocol does each model use":

```bash
oaw gateway status
```

---

## 1. `401` on a `messages` model

**Symptom**

Requests to an Anthropic-shaped upstream fail with HTTP 401. The gateway logs may show a
missing or malformed `Authorization` header, or nothing at all if your access log does not
record rejected auth.

**Cause**

`api_backend = "messages"` selects the **path** (`/v1/messages`). It does not select the
**header**. The header comes from `auth_scheme`, which defaults to `bearer` — so the client
sends `Authorization: Bearer <key>` to an upstream that wants `x-api-key: <key>`.

The two settings are independent by design; nothing inspects the key format and guesses.

**Fix**

```toml
[model.my-anthropic-model]
model       = "claude-sonnet-4"
api_backend = "messages"
auth_scheme = "x_api_key"     # ← the missing line
api_key     = "sk-..."
```

**Why this one is expensive**

A 401 reads as "my gateway rejected the credential", so the natural next step is to check the
key, the gateway's auth middleware, and the network path. All of those are fine. The fault is
a single absent config key, and nothing in the error message points at it.

**How to confirm quickly**

Turn on debug logging and look at the request headers the client actually sent:

```bash
oaw --debug -p "ping"
```

`oaw gateway status` also shows which model the credential is being resolved for
(`auth.status: byok (<model>)`), which tells you whether the right model entry is in play at
all.

---

## 2. The client prints the whole answer, then hangs

**Symptom**

The model's response appears on screen — complete, correct — and then the turn never
finishes. The process sits there. No error, no exit. In `-p` mode the command never returns,
so a script driving it blocks forever.

**Cause**

The gateway sent an SSE response with a `Content-Length` header **and** kept the connection
alive. The body is complete and the client has consumed it, but the client is still waiting
for the response to end. With `Content-Length` framing on a keep-alive connection, the
transport has no reason to consider the message finished until the socket closes or the
server sends the next thing.

This is a **gateway** bug, not a client bug — but it presents as a client hang, which is why
it wastes time.

**Fix (gateway side)**

Either:

- use chunked transfer encoding and send the terminating zero-length chunk when the stream
  ends, or
- close the connection when the stream ends.

Do not send `Content-Length` on an SSE response and then hold the connection open.

**How to confirm**

Check the response headers your gateway emits for a streaming request. If you see
`Content-Length` and the socket stays open after the last event, that is it. `curl -N -v`
against the endpoint shows both.

---

## 3. `serialization error: missing field input_tokens_details`

**Symptom**

```
serialization error: missing field `input_tokens_details`
```

The request reaches the gateway, the gateway returns 200, and the client rejects the
response.

**Cause**

On the `responses` backend, the `usage` object's detail sub-objects are **required fields**,
not optional ones. The client's usage struct declares them as mandatory:

```rust
pub struct ResponseUsage {
    pub input_tokens: u32,
    pub input_tokens_details: InputTokenDetails,   // required
    pub output_tokens: u32,
    pub output_tokens_details: OutputTokenDetails, // required
    pub total_tokens: u32,
}
```

A gateway that emits a minimal `usage` — the two token counts and `total_tokens` — produces
this error. The nested objects' own fields are required too: `cached_tokens` and
`reasoning_tokens` must be present, even when they are zero.

**Fix**

```json
"usage": {
  "input_tokens": 1234,
  "input_tokens_details":  { "cached_tokens": 0 },
  "output_tokens": 567,
  "output_tokens_details": { "reasoning_tokens": 0 },
  "total_tokens": 1801
}
```

Emit the whole shape on every response that carries `usage`. Zeroes are fine; absence is not.

**Note:** this fires on the terminal `response.completed` event, so you will see it *after*
the content has already streamed in. The text on screen is real; only the accounting frame is
malformed.

---

## 4. Duplicate requests, and the gateway logs look healthy

**Symptom**

The gateway records the same request two or three times (or more) in quick succession. Each
one returns 200. Eventually the client reports a failure, or the user sees the same output
repeated.

**Cause**

On the `responses` backend, a `response.completed` event whose `output` array is **empty** is
classified as an empty response. The client concludes the model produced nothing, raises an
empty-response error, and **retries**. Every retry is a fresh, successful-looking request on
the gateway side.

The retry is bounded by the model's `max_retries`, so it terminates — but it burns quota and
makes the gateway look fine while the client fails.

**Fix**

`response.completed` must carry a non-empty `output` array, and the event sequence leading to
it must be:

```
response.output_item.added
response.content_part.added
response.output_text.delta      (one or more)
response.content_part.done
response.output_item.done
response.completed
```

A stub `completed` event with `"output": []` is the trigger. See
[`gateway.md` §6.2](./gateway.md#62-responsecompleted-must-carry-a-non-empty-output-array).

**Related:** the client also distinguishes "reasoning only, no visible content" from "no
content at all" — a response that emits reasoning tokens but no text and no tool calls is
also treated as empty. If you are filtering or truncating content server-side, check you are
not dropping the visible text.

---

## 5. `404` on every request

**Symptom**

The gateway returns 404 for what should be a valid inference call.

**Cause**

`api_backend` does not match the paths your gateway serves. The three backends append fixed
paths to the configured base URL:

| `api_backend` | Path |
|---|---|
| `chat_completions` (default) | `/v1/chat/completions` |
| `responses` | `/v1/responses` |
| `messages` | `/v1/messages` |

If your base URL already ends in `/v1` and your gateway serves `/chat/completions` (no
version segment), you will get a 404 — the client always appends the versioned path.

**Fix**

Make the gateway serve the versioned paths, or set `base_url` to a prefix that makes the
concatenation come out right. Check what the client will actually request with:

```bash
oaw gateway status      # shows inference_base_url, the base each model inherits
oaw --debug -p "ping"   # shows the URL actually requested
```

---

## 6. `[model.*]` entries are being ignored

**Symptom**

You added model entries to `config.toml`, and `oaw gateway status` does not list them — or it
prints the warning:

```
⚠ catalog 来自网关 /models —— [model.*] 整表被丢弃（auth_provider_command 已配）
```

**Cause**

Setting **both** a custom endpoint (`models_base_url` or `models_list_url`) **and**
`auth_provider_command` switches the model catalogue source to the gateway's `/models`
response. The `[model.*]` table is dropped wholesale.

**Fix**

Pick one source of truth:

- Keep `[model.*]` authoritative: remove `auth_provider_command`.
- Let the gateway own the catalogue: declare `api_backend` on each `/models` row and drop
  your `[model.*]` entries.

If you need `auth_scheme = "x_api_key"`, you must keep `[model.*]` authoritative — the
gateway-declared path has no equivalent field. See
[`gateway.md` §5](./gateway.md#5-when-model-entries-get-dropped).

---

## 7. A gateway change "did not take"

**Symptom**

You changed the gateway URL, restarted the shell, and `oaw` still talks to the old host.

**Cause**

For `[endpoints]`, the config file beats the environment. A stale `models_base_url` in
`~/.oaw/config.toml` silently overrides `OAW_MODELS_BASE_URL`. This is verified behaviour,
and it is the opposite of the usual "env wins" expectation.

Separately, `OAW_CONFIG` / `OAW_CONFIG_PATH` overlays do **not** affect `[endpoints]` at all.

**Fix**

```bash
oaw gateway status      # check the provenance column, then
$EDITOR ~/.oaw/config.toml
```

Delete or update the key in the file. Do not assume an `export` fixed it. Full precedence
table in [`gateway.md` §8](./gateway.md#8-precedence-for-endpoints-verified).

---

## 8. `oaw` runs an older build than the one you just installed

**Symptom**

You installed a new binary, `oaw --version` still reports the old one.

**Cause**

There are two independent install locations:

| Mechanism | Path |
|---|---|
| `install.sh` / `install.ps1` | `~/.local/bin/oaw` (`$HOME\.local\bin\oaw.exe`) |
| `oaw update` (built-in updater) | `~/.oaw/bin/oaw` (`$HOME\.oaw\bin\oaw.exe`) |

Whichever directory comes first on `PATH` wins. Both installers warn when they detect the
other copy.

**Fix**

```bash
which -a oaw             # POSIX: list every oaw on PATH, in order
type -a oaw              # bash/zsh: the same, shell-native
where oaw                # Windows
```

Remove the copy you do not want, or reorder `PATH`. Pick one update mechanism and stay with
it.

---

## 9. `oaw gateway models` reports no credential

**Symptom**

```
No credential available to probe https://…/models.
Run `oaw login`, set XAI_API_KEY, or configure an auth provider first.
```

Or, when a credential exists but cannot be turned into a token:

```
Credential for this deployment exists but is not usable: …
Run `oaw login` to sign in again, or set XAI_API_KEY.
```

**Cause**

Credential resolution for this command tries, in order: the auth manager (which will refresh
an expired token if it can), then `XAI_API_KEY`, then `endpoints.deployment_key`.

Note that this command is deliberately lenient: it exits 0 with a message rather than a
non-zero status, because "not logged in yet" is not a failure of the diagnostic.

**Fix**

Read the two messages differently — they point in different directions:

- "No credential available" → you genuinely have nothing. Log in or set the key.
- "exists but is not usable" → the credential is on disk but expired/unrefreshable. Re-login;
  do not go looking at the gateway.

---

## 10. The model list does not match the gateway

**Symptom**

`oaw gateway models` lists model IDs the CLI does not offer, or `-m <id>` fails with an
unknown model.

**Cause**

Two separate lists exist: the gateway's `/models` response, and the catalogue the CLI
resolves (from `[model.*]`, or from the gateway when the catalogue is gateway-owned). They
drift when you add a model to the gateway but not to the config, or vice versa.

**Fix**

```bash
oaw gateway models      # what the gateway advertises, with declared api_backend
oaw gateway status      # what the CLI will actually route, with api_backend
```

Diff the two lists. If the CLI's list is empty with a custom endpoint, that is expected — a
custom endpoint disables the built-in catalogue, so you must declare `[model.<id>]` entries
yourself. `gateway status` says so explicitly:

```
(none — 未声明任何 [model.<id>]；自建网关下必须自己声明模型)
```

---

## 11. The folder-trust question never appears

**Symptom**

You expect `Do you trust the contents of this directory?` and instead go straight to the
hero box. It looks like the gate is broken.

**Cause**

It is not broken — three things have to hold, and a build from source fails the first one
by design.

1. **The binary must carry a version stamp.** `folder_trust_inert()` returns true when
   `option_env!("GROK_VERSION")` is `None`, i.e. for any locally built binary. That turns
   the whole feature off, and `decide()` rule 1 (`feature off -> trusted`) resolves every
   folder as trusted. Developers would otherwise be prompted on every run, so this is
   deliberate — but it means **a build from source silently trusts every directory**.
2. **The folder must contain repo-local code-exec config.** Rule 4 also resolves to
   trusted when nothing is there to protect. `AGENTS.md` / `CLAUDE.md` do **not** count;
   `.mcp.json`, `.grok/config.toml` (non-empty `[mcp_servers]` / `[plugins].paths` /
   contributing `[permission]`), `.claude/settings*.json`, hooks, plugins, agents, skills
   and rules dirs do.
3. **You must be signed in.** The question renders *after* `AuthState::Done`; while the
   login screen is up it never appears. With no credential, all you see is the login screen.

**Fix**

To see the gate in a from-source build, simulate a release build and give the folder
something to protect:

```bash
mkdir -p /tmp/trust-demo && cd /tmp/trust-demo
git init -q && echo '{}' > .mcp.json

GROK_TEST_VERSION=0.0.0-sim GROK_FOLDER_TRUST=1 oaw
```

`GROK_TEST_VERSION` is the load-bearing switch: it makes `folder_trust_inert()` return
false. `GROK_FOLDER_TRUST=1` is only explicit intent — the default is already on once the
build is not local. Note the ordering: the `is_local_build` early-return happens *before*
the env tier is read, so `GROK_FOLDER_TRUST=1` alone does nothing for a self-built binary.
`GROK_FOLDER_TRUST=0` is an effective opt-out in either case.

To skip the prompt for a folder you already trust, use `--trust` or answer `y` once; the
grant is persisted to `~/.oaw/trusted_folders.toml`.

> `GROK_FOLDER_TRUST` has no `OAW_`-prefixed alias — it is read through a plain
> `std::env::var`, so `OAW_FOLDER_TRUST` has no effect.

---

## Getting more signal

```bash
oaw --debug -p "ping"                 # debug logging to stderr
oaw --debug --debug-file /tmp/oaw.log -p "ping"   # debug logging to a file
oaw doctor                            # terminal / clipboard / colour / input
oaw inspect                           # configuration discovered for this directory
oaw inspect --json                    # the same, machine-readable
```

`--debug` is the only reliable way to see the URL actually requested and the auth header
actually sent. Every 401 and 404 in this document was originally diagnosed that way.
