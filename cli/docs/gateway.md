# Pointing `oaw` at your own gateway

By default `oaw` talks to the vendor's hosted cli-chat-proxy. Everything in this document is
about replacing that with a gateway you control.

There are exactly **four** independent decisions, and mixing them up is where most of the
debugging time goes:

| Decision | Config knob | Values |
|---|---|---|
| Which backend am I on at all? | `[cli] mode` | `gateway` \| `byok` \| `local` |
| Where do requests go? | `[endpoints] models_base_url` / `cli_chat_proxy_base_url` / `models_list_url` | any base URL |
| Which wire protocol does this model speak? | `[model.<id>] api_backend` | `chat_completions` \| `responses` \| `messages` |
| Which auth header does this model need? | `[model.<id>] auth_scheme` | `bearer` \| `x_api_key` |

The first row decides whether the other three even apply — see
[Which backend](#which-backend-cli-mode). `api_backend` and `auth_scheme` are **independent**;
see [§3](#3-api_backend-and-auth_scheme-are-independent).

---

## Which backend: `[cli] mode`

The first row of that table is the one that decides whether the rest even apply. `[cli] mode`
is the top-level switch; it says which backend you are on, and therefore where the
`[endpoints]` and `[model.*]` values are read from.

| `mode` | Inference goes to | Needs |
|---|---|---|
| `gateway` | your team gateway's `/v1/*` | `[gateway] base_url` + a credential |
| `byok` | a third party you name | `[gateway] base_url` + a credential |
| `local` | the compiled-in upstream (default) | nothing |

`local` is the default and changes nothing for existing installs.

### Choosing it

Two entry points, both writing the same key.

**First run.** On an install that has never expressed a preference, the welcome screen shows a
three-row card where the menu normally sits:

```
╭──────────────────────────────────────────────────────────╮
│ 首次使用 · 选择连接方式                                   │
│ 稍后可改 ~/.oaw/config.toml                              │
│ ▸ 团队网关   推理与会话走网关                              │
│   自己的 API Key  直连第三方，不经网关                    │
│   本地模式   保持当前行为                                  │
│ ↑↓ 切换　Enter 确认　Esc 稍后                             │
╰──────────────────────────────────────────────────────────╯
```

`↑`/`↓` to move, `Enter` to confirm, `Esc` to skip. Skipping records `local` — an unset mode
is exactly what brings the card back, so "later" has to be written down somewhere. Any other
keypress falls through to the prompt, so the card never blocks you from just typing.

The card is suppressed when `[model.*]` or `[endpoints] models_base_url` is already set: those
mean you already made a deliberate choice, and asking again would be noise. It also never
appears on non-first-run launches once any mode is recorded.

**The config file.** Set it by hand and the card never appears:

```toml
[cli]
mode = "gateway"
```

### Precedence

Environment wins over the file, matching `[endpoints]`. Both prefixes are accepted
(`OAW_` is canonical, `GROK_` is the legacy fallback):

| Knob | Env |
|---|---|
| `[cli] mode` | `OAW_CLI_MODE` / `GROK_CLI_MODE` |
| `[gateway] base_url` | `OAW_GATEWAY_BASE_URL` / `GROK_GATEWAY_BASE_URL` |
| `[gateway] api_key` | `OAW_GATEWAY_API_KEY` / `GROK_GATEWAY_API_KEY` |
| `[gateway] mirror_sessions` | — (config only) |

### Fail-closed parsing

A misspelled mode is an **error**, never a silent fallback to `local`. Falling back would send
your traffic to the upstream default while you believe you configured a gateway — a failure
that stays invisible until someone audits the egress. The same rule applies to `gateway` and
`byok` with no `base_url`.

Resolve what actually took effect with `oaw gateway status` — see [§7](#7-diagnostics), which
prints the mode, its source, and the base URL's source on one screen.

### Where `base_url` points, and where it does not

Write `base_url` **up to and including `/v1`** — `https://gateway.internal/v1`. Two consumers
depend on that:

| Consumer | URL |
|---|---|
| Inference | `{base_url}/chat/completions` (or `/responses`, `/messages`) |
| Model list (`oaw gateway models --probe`) | `{base_url}/models` |

Session mirroring is the exception. The event ingress
(`POST /sessions/:sessionId/external-events`) is registered on the **site root**, with no
prefix, so the client strips a trailing `/v1` before building that URL:

```
base_url  = https://gateway.internal/v1
events    = https://gateway.internal/sessions/<id>/external-events
```

The failure mode if this were wrong is worth spelling out, because nothing reports it: a
`/v1/sessions/...` request returns 404, the client classifies 404 as `Fatal` (retrying a wrong
path cannot help), and mirroring stops silently. Unit tests stay green because they never make
a real request. That is why the stripping lives in `GatewaySettings::events_base_url()` with a
test per URL shape, rather than being inlined at the call site.

Only a **trailing** `/v1` is stripped: `https://host/api/v1` → `https://host/api`, and
`https://host/v1/proxy` is left alone. A `base_url` that omits `/v1` is passed through
unchanged — the client does not guess a missing version segment.

### The credential has to match on both sides

`[gateway] api_key` is not a model credential. It is the token the CLI presents to **your
gateway**, sent as `Authorization: Bearer <api_key>`. The gateway compares it against its own
`OPENAWORK_CLI_API_KEY` environment variable.

Both sides must carry the **same string**:

```toml
# ~/.oaw/config.toml  (CLI side)
[gateway]
api_key = "the-shared-secret"
```

```bash
# gateway environment
OPENAWORK_CLI_API_KEY="the-shared-secret"
```

Two different failures, and they mean opposite things:

| Gateway config | CLI sends | Result | Whose problem |
|---|---|---|---|
| `OPENAWORK_CLI_API_KEY` unset | anything | **503** `cli_key_absent` | deployment — the gateway is refusing all CLI traffic, not rejecting your key |
| set, differs from CLI | wrong key | **401** `unauthorized` | configuration — the two sides disagree |

The 503 is deliberate. The gateway listens on `0.0.0.0` by default, so an unset key must mean
"closed", never "open" — otherwise every reachable deployment would accept event writes from
anyone. That is also why the CLI classifies 503 as `Fatal` and does **not** retry: retrying a
misconfiguration just spins.

Session mirroring additionally needs an owner account. The gateway resolves it from
`OPENAWORK_CLI_USER_EMAIL` when set, otherwise from the single account that has a provider
configured; with several accounts and no email it answers 409 `cli_user_unresolved`. The mirror
record must land under the same owner as the events, so a mismatch shows up as 403
`session_owned_by_other_user` rather than a silently orphaned session.

### `byok`: where the base URL and the credential go

`[gateway] base_url` **does** route inference in `byok` mode — it becomes the fallback for
`[endpoints] models_base_url`. Priority:

```
[model.<id>].base_url            (per-model, highest)
  > [endpoints] models_base_url  (explicit)
  > [gateway] base_url           (this fallback)
  > built-in default
```

So a `byok` config with only `[gateway] base_url` set does send requests to that host.

`[gateway] api_key` reaches inference the same way. It joins the credential chain here:

```
[model.<id>].api_key
  > [model.<id>].env_key
  > [model.<id>].auth_provider
  > [gateway] api_key              ← the mode-wide credential
  > session token                  ← first-party hosts only
  > XAI_API_KEY
  > none
```

The three tiers above `[gateway] api_key` are your explicit per-model choice and are never
overridden by it. The two below lose to it: a user who named a gateway meant that host to
authenticate with that secret, so a leftover login or a stray `XAI_API_KEY` does not win.

So a complete `byok` config is the base URL plus one credential, and the credential can live on
the mode instead of on every model:

```toml
[cli]
mode = "byok"

[gateway]
base_url = "https://third-party.example/v1"
api_key  = "sk-..."          # ← reaches inference for every model without its own key

[model.my-model]
model       = "some-model-id"
api_backend = "chat_completions"
```

Putting the key on `[model.my-model]` instead works too, and wins if you set both — that is how
you point two models at two different upstreams under one `[gateway] base_url`.

`local` mode ignores `[gateway] api_key` entirely, exactly as it ignores `[gateway] base_url`: a
leftover key on an install that never opted in changes nothing.

Two things this deliberately does **not** do:

- It does not make the model "BYOK" in the CLI's own bookkeeping. `has_own_credentials()` stays
  `false`, so session-token refresh and the `ModelByok` gate behave exactly as they did before.
  A gateway token is a mode-wide secret, not a per-model key.
- It does not change `auth.status` in `oaw gateway status`. That line reports a *model*
  credential (`byok (<model>)`), and a gateway user still has none — which is the truth, not a
  missing feature.

### What gets mirrored, and how to stop it

`[gateway] mirror_sessions` defaults to **`true`** in `gateway` mode. A user who only set
`mode = "gateway"` to route inference through the gateway is also, without asking, sending the
session's event stream to it. That default is intentional — a gateway user almost always wants
the Web/Desktop to see the session — but it should not be a surprise, so it is written down
here and printed by `oaw gateway status`.

What is mirrored:

- The run's **event stream**: assistant text, thinking, tool calls and their results, plans,
  permission prompts, and the run's terminal bookend.
- **Not** your workspace. No files are uploaded, no diffs, no directory listings.

Turn it off:

```toml
[gateway]
mirror_sessions = false
```

Inference still goes through the gateway; only the event mirroring stops. In `byok` and `local`
modes the value is forced to `false` regardless of what the file says — there is no gateway to
mirror to, and silently honouring `true` would imply a target that does not exist.

One consequence worth knowing: if the buffer that holds undelivered events overflows, that
run's mirror is abandoned rather than renumbered. The gateway's dedupe key is
`(sessionId, clientRequestId, seq)` and it does not backfill gaps, so renumbering would make
the gateway accept old events as new ones — the timeline would shift wholesale instead of
showing a gap. A dropped mirror is visible; a shifted one is not.

---

## 1. Minimal working config

`~/.oaw/config.toml`:

```toml
[endpoints]
models_base_url        = "https://gateway.internal/v1"
models_list_url        = "https://gateway.internal/v1/models"
cli_chat_proxy_base_url = "https://gateway.internal/v1"

[model.claude-sonnet]
model       = "claude-sonnet-4"
api_backend = "messages"
auth_scheme = "x_api_key"
api_key     = "sk-..."

[model.gpt-5]
model       = "gpt-5"
api_backend = "responses"
api_key     = "sk-..."
```

Verify it before you run a single prompt:

```console
$ oaw gateway status
home
  /home/you/.oaw

gateway (inference)
  inference_base_url     https://gateway.internal/v1   [config: https://gateway.internal/v1]
  cli_chat_proxy_base_url https://gateway.internal/v1   [config: https://gateway.internal/v1]
  models_list_url        https://gateway.internal/v1/models   [config: https://gateway.internal/v1/models]
  xai_api_base_url       https://api.x.ai/v1   [api-key auth only]

models (api_backend 决定打哪条路径)
  claude-sonnet          messages
  gpt-5                  responses

auth
  status                 byok (claude-sonnet)
  issuer                 https://auth.x.ai

distribution
  withheld: telemetry, error_reporting, voice
```

Every line carries its provenance:

- `[config: <raw>]` — a non-default value is in effect, and `<raw>` is what was configured.
  Note this label appears for **both** config-file and environment-variable sources; it does
  not distinguish them.
- `[default]` — no value was configured anywhere; this is the compiled-in default.
- `[derived: {models_base_url}/models]` — computed from another key rather than set directly.

That provenance column is the whole point of the command. `oaw models` tells you *what*
models exist and `oaw inspect` dumps raw config, but neither tells you which value is
actually in effect and why.

---

## 2. `[endpoints]` reference

All keys are optional. All are also settable by environment variable — but **for this table
the config file wins over the environment variable.** See
[§8](#8-precedence-for-endpoints-verified) before you reach for `export`.

| Key | Env (`OAW_*`, falling back to `GROK_*`) | Meaning |
|---|---|---|
| `models_base_url` | `MODELS_BASE_URL` | Base URL used for inference. Setting it (or `models_list_url`) marks the endpoint as *custom* |
| `cli_chat_proxy_base_url` | `CLI_CHAT_PROXY_BASE_URL` | Base URL for the cli-chat-proxy: auxiliary services, and inference when auth is session/OAuth rather than an API key |
| `models_list_url` | `MODELS_LIST_URL` | Full URL for the model list. Alias: `models_endpoint` |
| `xai_api_base_url` | `XAI_API_BASE_URL` | Public xAI API base, used **only** for API-key auth. Default `https://api.x.ai/v1` |
| `deployment_key` | `DEPLOYMENT_KEY` | Enterprise deployment management key |
| `feedback_base_url` | `FEEDBACK_BASE_URL` | Where feedback submissions go. Defaults to the proxy |
| `managed_config_url` | `MANAGED_CONFIG_URL` | `oaw setup` endpoint. Defaults to `{proxy}/deployment/config` |
| `trace_upload_url` | `TRACE_UPLOAD_URL` | Trace upload endpoint. Defaults to the proxy |

### How the three URL keys resolve

The resolution logic is small enough to state exactly:

```
proxy_url()               = cli_chat_proxy_base_url   (if set and non-blank)
                          = <built-in default proxy>

resolve_inference_base_url() = models_base_url        (if set)
                             = proxy_url()

resolve_models_list_url() = models_list_url           (if set)
                          = models_base_url + "/models"   (if models_base_url set)
                          = proxy_url() + "/models"
```

So in practice:

- **`models_base_url` is the one that matters for inference.** It is also what
  `oaw gateway status` labels `inference_base_url`.
- **`cli_chat_proxy_base_url` is the fallback for everything else** — and the actual
  inference destination when you are authenticated by session rather than by API key.
  If your gateway serves both roles, set both to the same URL.
- **`models_list_url` exists because gateways do not always put the model list at
  `{base}/models`.** Set it explicitly when yours does not.

`has_custom_endpoint()` is true when either `models_base_url` or `models_list_url` is set.
That flag is what makes the CLI **skip its built-in model catalogue**, which is why a custom
gateway requires you to declare your own `[model.<id>]` entries — see
[§5](#5-when-model-entries-get-dropped).

> **Footgun:** a blank string is not the same as an absent key. An empty *environment
> variable* is ignored (`OAW_MODELS_BASE_URL=` behaves as unset), but a blank value in
> TOML — `models_base_url = ""` — still counts as "set", so the endpoint is treated as
> custom and the inference base becomes the empty string. Delete the key instead of
> blanking it.

### Environment-only setup

If you would rather not touch the config file:

```bash
export OAW_MODELS_BASE_URL="https://gateway.internal/v1"
export OAW_MODELS_LIST_URL="https://gateway.internal/v1/models"
export OAW_CLI_CHAT_PROXY_BASE_URL="https://gateway.internal/v1"
```

This works only if `~/.oaw/config.toml` does **not** also set `[endpoints] models_base_url` —
the file wins (§8). An empty environment variable (`OAW_MODELS_BASE_URL=`) is treated as
unset and falls back to the next source.

`GROK_MODELS_BASE_URL` and friends are still read as a fallback for the transition period.
`oaw gateway status` prints both spellings in its closing hint so you always know which
variable to set.

---

## 3. `api_backend` and `auth_scheme` are independent

This is the single most important thing on this page.

They are two different layers:

- **`api_backend` picks the URL path and the request/response shape.**
- **`auth_scheme` picks the header that carries the credential.**

| `api_backend` | Path appended to the base URL | `auth_scheme = "bearer"` | `auth_scheme = "x_api_key"` |
|---|---|---|---|
| `chat_completions` (default) | `/v1/chat/completions` | `Authorization: Bearer <key>` | `x-api-key: <key>` |
| `responses` | `/v1/responses` | `Authorization: Bearer <key>` | `x-api-key: <key>` |
| `messages` | `/v1/messages` | `Authorization: Bearer <key>` | `x-api-key: <key>` |

`auth_scheme` defaults to `bearer`. Nothing derives it from `api_backend` — there is no
heuristic that inspects the key format and picks a header for you.

### Why this bites people

An Anthropic-shaped upstream serving `/v1/messages` wants `x-api-key`, not
`Authorization: Bearer`. If you set only `api_backend = "messages"`, the client sends the
request to the right path with the wrong header. The gateway answers **401**.

A 401 sends you looking at the gateway. The actual fault is a missing line in your config:

```toml
[model.my-model]
api_backend = "messages"
auth_scheme = "x_api_key"   # ← this line
```

Rule of thumb: **`messages` upstreams usually need `x_api_key`.** OpenAI-shaped upstreams
(`chat_completions`, `responses`) usually need `bearer`.

Historical note, because it explains a confusing symptom: `auth_scheme` used to exist only
on the gateway's `/models` response type, not on `[model.<id>]`. Writing it in `config.toml`
produced only an "unrecognised key" warning and was silently dropped, so the client fell back
to `Bearer` forever. It is now parsed on `[model.<id>]` as well. If you are on an older
build, that is the bug you are hitting.

---

## 4. `[model.<id>]` reference

The table key is the model's name inside the CLI (what you pass to `-m`). These fields are
the ones relevant to a custom gateway:

| Field | Type | Notes |
|---|---|---|
| `model` | string | The model ID sent on the wire. Defaults to the table key |
| `api_backend` | `chat_completions` \| `responses` \| `messages` | Defaults to `chat_completions` |
| `auth_scheme` | `bearer` \| `x_api_key` | Defaults to `bearer` |
| `api_key` | string | Inline credential |
| `env_key` | string or array | Name(s) of environment variables to read the credential from |
| `auth_provider` | string | Name of an `[auth_provider.<name>]` helper that mints the token. Static `api_key` / `env_key` win when both are set |
| `base_url` | string | Overrides the inference base URL for this model only |
| `api_base_url` | string | When set, `base_url` is used for session auth and `api_base_url` for API-key auth |
| `name`, `description` | string | Display strings |
| `context_window` | integer | Defaults to 200 000 |
| `max_completion_tokens` | integer | Per-request cap |
| `max_request_bytes` | integer | Body cap. Defaults to 30 MB for `messages`, 50 MiB otherwise |
| `temperature`, `top_p` | float | Sampling knobs |
| `extra_headers`, `query_params`, `env_http_headers` | table | Injected into every request for this model |
| `hidden` | bool | Hide from the model picker while keeping it addressable by `-m` |
| `supports_reasoning_effort`, `reasoning_effort`, `reasoning_efforts` | | Reasoning controls, if the upstream has them |

A model entry with nothing but `model` and `api_key` inherits everything else — including
`base_url = endpoints.resolve_inference_base_url()`.

---

## 5. When `[model.*]` entries get dropped

If you configure **both** a custom endpoint (`models_base_url` or `models_list_url`) **and**
`auth_provider_command`, the CLI takes the model catalogue from the gateway's `/models`
response instead of your config file, and the entire `[model.*]` table is discarded.

`oaw gateway status` detects this and says so:

```
models (api_backend 决定打哪条路径)
  ⚠ catalog 来自网关 /models —— [model.*] 整表被丢弃（auth_provider_command 已配）
    per-model 协议改由网关声明；带方括号的就是它声明的 backend：
```

The per-model protocol has not disappeared — it moved. The gateway now declares it, by
including `api_backend` on each row of the `/models` response:

```json
{
  "data": [
    { "id": "claude-sonnet-4", "api_backend": "messages" },
    { "id": "gpt-5",           "api_backend": "responses" }
  ]
}
```

`oaw gateway models` prints whatever the gateway declared, in brackets:

```
https://gateway.internal/v1/models

Available models (2):
  - claude-sonnet-4  [messages]
  - gpt-5  [responses]
```

If no row declares `api_backend`, the command says so and everything routes to
`chat_completions`:

```
  (no `api_backend` declared — all route to chat_completions)
```

Note that `auth_scheme` has no equivalent on the gateway-declared path. If you need
`x_api_key` on a `messages` upstream, do not also set `auth_provider_command` — keep the
`[model.*]` table authoritative.

---

## 6. Two hard constraints for gateway implementers

These are not style preferences. Both were established by hitting them: a gateway that
violates either will appear to work and then fail in a way that looks like a client bug.

### 6.1 SSE responses must terminate the HTTP connection properly

A streaming response that carries `Content-Length` **and** keeps the connection alive will
make the client hang after it has printed the whole answer. The content arrives, the model's
output is visible on screen, and then the turn never completes — the client is still waiting
for the end of a body it has already received in full.

Either:

- use chunked transfer encoding and send the terminating zero-length chunk, or
- close the connection when the stream ends.

Do not leave a `Content-Length`-framed SSE body on a keep-alive connection. The symptom
("it prints everything then just sits there") is easy to misread as a model or client hang,
so check the framing first.

### 6.2 `response.completed` must carry a non-empty `output` array

For `api_backend = "responses"`, the terminal event is not allowed to be a stub.

**The event sequence must be:**

```
response.output_item.added
response.content_part.added
response.output_text.delta      (one or more)
response.content_part.done
response.output_item.done
response.completed
```

**And `response.completed` must carry a non-empty `output` array.**

An empty `output` array is classified as an empty response. The client treats that as "the
model produced nothing", raises an empty-response error, and **retries** — so you get
repeated duplicate requests and eventually a failure, while the gateway logs show successful
200s.

**`usage.input_tokens_details` and `usage.output_tokens_details` are required fields.** The
client's usage struct declares them as mandatory, so omitting either produces a
deserialisation error rather than a degraded value:

```
serialization error: missing field `input_tokens_details`
```

A minimal acceptable `usage` object:

```json
"usage": {
  "input_tokens": 1234,
  "input_tokens_details":  { "cached_tokens": 0 },
  "output_tokens": 567,
  "output_tokens_details": { "reasoning_tokens": 0 },
  "total_tokens": 1801
}
```

The nested objects are required too, not just the two names — `cached_tokens` and
`reasoning_tokens` must be present (zero is fine).

---

## 7. Diagnostics

Two commands, both offline-safe for `status`:

### `oaw gateway status`

Effective values plus the source of each. Already shown in [§1](#1-minimal-working-config).

The `mode` block comes first, because it decides how everything below should be read:

```console
mode ([cli] / [gateway])
  cli_mode               gateway   [config]
  gateway_base_url       https://gw.example/v1   [config]
  mirror_sessions        true   [default]
  credential             configured
  reachability           (not probed — 加 --probe 检测)
```

The source tag is one of `[default]` (nothing configured), `[config]` (from
`~/.oaw/config.toml`), or `[env]` (from an `OAW_*` / `GROK_*` variable). It names the layer,
not the file or the variable — set both and you get `[env]`, because environment wins.

- `cli_mode` — `gateway` / `byok` / `local`. `[default]` here means the first-run card was never
  answered **and** no `[cli] mode` was written — i.e. the next launch will show the card.
- `gateway_base_url` — printed as `(unset — …)` when the mode requires one and none is set,
  and as `(none — …)` when the mode does not need one. A missing required URL is an error at
  resolve time, but `status` still prints everything else so you get a full picture.
- `credential` — `configured` or `none`. The value and its source are **never** printed; this
  output is routinely pasted into issues.
- `reachability` — only with `--probe`; issues `GET {base_url}/models` with a 3-second budget
  and prints either `ok  GET <url> → N models in Nms` or `FAILED  GET <url> → <reason>`.

Also reports:

- `auth.status` — `api_key`, `session`, `byok`, `deployment_key`, or `none`, with a detail
  string (for `byok` it names the model whose credentials are in play)
- `auth.issuer` — the OAuth/OIDC issuer, if one is configured
- `distribution.withheld` — capabilities this build disables (in this repository: telemetry,
  error reporting, voice)
- whether the catalogue comes from the gateway rather than your config

Add `--json` for machine-readable output:

```bash
oaw gateway status --json
```

### `oaw gateway models`

Issues `GET {models_list_url}` and prints the result — no agent, no session, no UI. This is
the fastest way to align a gateway's model IDs with your config.

```bash
oaw gateway models
oaw gateway models --json
```

Behaviour worth knowing:

- Accepts both the OpenAI-style envelope `{"data": [{"id": …}]}` and a bare top-level array.
  Each row may be an object with `id`, or a plain string.
- Reads `api_backend` from each row when present, and reports its absence explicitly rather
  than failing.
- Credential resolution tries the auth manager first (refreshing an expired token if
  possible), then `XAI_API_KEY`, then `endpoints.deployment_key`.
- A missing credential is reported as a message, not a non-zero exit — this is a diagnostic
  command and should not punish "not logged in yet".
- On an HTTP error it prints the status, the response body, and which variable to set if the
  gateway serves a different path.

---

## 8. Precedence for `[endpoints]` (verified)

This table has its own rules, and they are not the "env overrides the file" intuition. What
follows was established by running `oaw gateway status` under each combination:

| Setup | Effective `models_base_url` | Wins? |
|---|---|---|
| Nothing configured | built-in default proxy | — |
| `OAW_MODELS_BASE_URL` only | the env value | ✅ env applies |
| `~/.oaw/config.toml` only | the file value | ✅ file applies |
| **both** | **the file value** | ✅ **file wins over env** |
| `OAW_CONFIG_PATH` overlay only | built-in default proxy | ❌ overlay ignored |
| overlay + env | the env value | ❌ overlay still ignored |

So, in order of increasing strength, for `[endpoints]`:

1. Compiled-in defaults
2. `OAW_*` environment variables (falling back to `GROK_*`)
3. `~/.oaw/config.toml` — **overrides the environment**
4. Per-model `[model.<id>].base_url` — overrides `models_base_url` for that model

Two consequences worth internalising:

- **An `export` in your shell profile will not beat a stale key in `config.toml`.** If a
  gateway switch "did not take", open the config file before you debug the environment. This
  is the opposite of what most operators expect.
- **`OAW_CONFIG` / `OAW_CONFIG_PATH` do not affect `[endpoints]`.** They are honoured
  elsewhere in the configuration, but this table is resolved without them. Do not rely on
  the overlay to repoint a gateway.

### Where `[gateway] base_url` sits in that order

In `gateway` and `byok` mode, `[gateway] base_url` is a **fallback for
`[endpoints] models_base_url`**, not a fourth independent knob. When the process assembles its
config, a mode that requires a base URL writes its `base_url` into `models_base_url` — but only
if `models_base_url` is unset. So the full order, strongest first, is:

```
[model.<id>].base_url              per model, always wins
  [endpoints] models_base_url      explicit, wins over [gateway]
    [gateway] base_url             the coarse switch (gateway / byok only)
      compiled-in default
```

Because `models_base_url` is also seeded from `OAW_MODELS_BASE_URL`, an environment value there
counts as "set" and therefore beats a `[gateway] base_url` from the file. That is the one place
where the specific knob beats the coarse one even when it came from the environment.

Two things follow that are easy to trip over:

- **`local` mode ignores `[gateway]` entirely.** A leftover `[gateway] base_url` on a `local`
  install changes nothing.
- **A mode with a base URL makes the endpoint "custom"** (`has_custom_endpoint()`), which means
  the built-in model catalogue is skipped and the list comes from `{base_url}/models`. Declare
  your own `[model.<id>]` entries, exactly as for a hand-configured gateway.

**TBD:** whether `/etc/oaw/managed_config.toml` and `/etc/oaw/requirements.toml` participate
in `[endpoints]` resolution at all, and at which position in the order above. The code path
merges the effective config over the env-derived defaults, which suggests they do, but this
was not verified experimentally — no system config directory was available to test against.
Verify with `oaw gateway status` on a machine that has one before relying on it.

---

## 9. Checklist when a request fails

1. `oaw gateway status` — is `inference_base_url` the host you expect, and does the `models`
   section list the model with the `api_backend` you expect?
2. `oaw gateway models` — does the gateway's own `/models` agree with your config?
3. Wrong header? Check `auth_scheme`. A 401 on `messages` almost always means this.
4. Wrong path? Check `api_backend`. A 404 usually means this.
5. Hangs after printing the answer? Check the gateway's SSE framing (§6.1).
6. Duplicate requests or `serialization error: missing field …`? Check §6.2.

Then read [`troubleshooting.md`](./troubleshooting.md) for the full symptom list.

---

## 10. Wiring `oaw` to an OpenAWork agent-gateway (status)

The gateway in `services/agent-gateway` is **not** an OpenAI-compatible inference endpoint. This
section records what it actually serves and what `oaw` would need, so nobody has to re-derive it.
Every claim below comes from reading route registration and the CLI's fetch code, not from a live
request — the facade described in §10.3 does not exist yet, so there is nothing to probe.

### 10.1 The one channel that already exists: `GET /settings`

`crates/codegen/xai-grok-cloud-config/src/settings_fetch.rs` already talks to a first-party
service, and it is fully wired:

```
GET {cli_chat_proxy_base_url}/settings
```

| Aspect | Value |
|---|---|
| Default base | `https://cli-chat-proxy.grok.com/v1`, so the real URL is `.../v1/settings` |
| Override | `OAW_CLI_CHAT_PROXY_BASE_URL` (legacy `GROK_…` still read) |
| Headers | `Authorization: Bearer <key>`, `X-XAI-Token-Auth`, `x-userid`, `x-grok-client-version`, `x-grok-client-identifier`, plus `x-email` when one is present |
| Retry | 5xx and network errors retry with linear backoff; **401 stops immediately**; other non-2xx and parse failures stop |
| Outcomes | `Fetched` / `Rejected` (401) / `Retry` (everything else) |

The payload is `RemoteSettings` (`xai-grok-config/src/remote_settings.rs`). Every field is
`Option` with `#[serde(default)]`, so a partial JSON body is valid and anything you omit falls
back to local config.

It carries **policy, not data**: `leader_mode`, `sandbox_mode`, `release_channel`,
`folder_trust_enabled`, `max_upload_file_bytes`, `file_toolset`, `lsp_tools_enabled`,
`inference_idle_timeout_secs`, `mcp_startup_timeout_secs`, `session_registry_enabled`,
`doom_loop_recovery`, worktree GC policy, and the memory/pruning knobs.

**There is no model catalogue field in it.** Serving `GET /settings` gets you fleet policy, not
the model list.

### 10.2 Login: the issuer is a compile-time constant

Three facts, in order of how surprising they are:

1. **`RemoteSettings` declares `oauth2_issuer`, `oauth2_client_id` and `grok_oauth_enabled` — and
   all three have zero consumers.** A `grep` across `cli/crates` finds only the declaration site.
   They are schema, not behaviour: serving them today changes nothing. Do not design around them.
2. **`xai_oauth2_issuer()` returns one of two statics** — the production xAI issuer, or
   `http://localhost:22255` when `OAW_LOCAL_AUTH` is set to a non-empty, non-`"0"` value. Nothing
   else can move it.
3. **The gateway has no OIDC surface.** It authenticates with JWT (`@fastify/jwt`) over
   password/TOTP, and exposes no device-code flow and no `.well-known` discovery document.

Consequence: `oaw login` cannot log in to the gateway. You can **bypass** login instead — put a
token in `[model.<id>].api_key` or `[endpoints].deployment_key`. The header shape
(`Authorization: Bearer …`) is the same one the gateway expects, so the transport works; only
issuance does not.

### 10.3 Models and inference

- The gateway serves **no** `/v1/*` route and **no** bare `/models`. The `/v1/chat/completions`,
  `/v1/responses` and `/models` strings you find in that codebase are what it sends **upstream**
  (`provider/upstream-models.ts`, `verification/verify-openai-responses.ts`), not what it serves.
- Its model data sits behind `/settings/providers/upstream-models` — a JWT-protected management
  route shaped for the web UI, not an OpenAI `/models` response.
- So pointing `models_base_url` at the gateway yields a 404, and `oaw gateway models` has nothing
  to read.

To make `oaw` work against it, the gateway needs an OpenAI-compatible facade:
`GET /models` plus `POST /v1/chat/completions`. **On the CLI side no code change is required** —
`[model.<id>]` already carries `base_url`, `api_backend`, `auth_scheme` and `api_key`.

### 10.4 Sessions and workspaces

There is no client for them. Searching `cli/crates` for `api/sessions` or `api/workspaces` returns
nothing. The CLI keeps sessions under `~/.oaw/`; the gateway keeps them in SQLite. Two storage
models, no bridge.

Before writing one, decide the direction: upload local sessions to the gateway, or resume gateway
sessions in the CLI. The data models differ (event stream vs message table), so the mapping has to
be designed first — this is not a plumbing task.

### 10.5 Summary

| Goal | Status | Cheapest path |
|---|---|---|
| Fleet policy from the gateway | channel exists, gateway does not serve it | implement `GET /settings` returning `RemoteSettings`; CLI unchanged |
| Model catalogue | not connected | `GET /models` on the gateway; CLI unchanged |
| Inference | not connected | OpenAI-compatible facade on the gateway; CLI unchanged |
| `oaw login` against the gateway | not possible | gateway has no OIDC; use `api_key` / `deployment_key` |
| Session / workspace sync | not implemented | new work on both sides; settle semantics first |
