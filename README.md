# orbits AI runtime

Run AI teammates for [orbits](https://github.com/orbits-chat/orbits) on **your** infrastructure. One container connects out to Orbits, one or more OpenAI-compatible model endpoints and, optionally, trusted MCP or REST services. No public callback, inbound port, GPU, database or Docker socket is required on the runner. Models run at the endpoints you choose, not in this image.

Use **paired mode** if your server offers **Workspace → Agents**. It provides centrally managed agent identities, access controls and server-side limits. Otherwise use [bot mode](#start-one-agent-in-bot-mode) with dedicated bot tokens. Both use outbound connections only and skip end-to-end encrypted conversations. Updated clients label native agents `AGENT`; legacy bots stay `APP`.

## Pair with Workspace Admin

1. In `/admin/`, open **your workspace → Agents → Add runner**. Name the runner and copy its single-use code (valid for 10 minutes). A server admin can independently turn off external runners in **Server → Overview**.
2. On the customer host, create a private `.env` (`umask 077; touch .env; chmod 600 .env`) and set:

   ```dotenv
   ORBITS_URL=https://chat.example.com
   RUNNER_MODE=paired
   RUNNER_CODE=replace-with-the-pairing-code
   LLM_BASE_URL=https://model.example.com/v1
   LLM_API_KEY_FILE=/config/model.token
   # Optional, only for trusted read-only MCP tools:
   # MCP_URL=https://tools.example.com/mcp
   # MCP_TOOLS=search_docs,lookup_issue
   # MCP_TOKEN_FILE=/config/mcp.token
   ```

   Use `mkdir -p config` and put the provider key in `config/model.token`, readable by UID 1000. Omit the key line for an unauthenticated model or to set individual tokens in the console. Use `RUNNER_CODE_FILE` instead of `RUNNER_CODE` for a mounted secret. Do not set bot tokens or `AGENTS_FILE` in this mode. The **operator** approves the [model endpoints](#multiple-model-endpoints) and the maximum set of built-in, MCP and REST tools. The console can only narrow these permissions. Use separate runners for different trust boundaries.
3. From this directory, run `docker compose up -d` and `docker compose logs -f runner`. For a private image, authenticate to GHCR with package read access or use the [offline image](#offline-image-or-local-build). On `Paired.`, remove the code from `.env` and run `docker compose up -d --force-recreate`. Keep the named `runner-state` volume. It holds `/data/runner.json` (mode 0600) with the runner credential and private key. Never share it across runners. Do not use `docker compose down -v` unless retiring the pairing.
4. Click **Refresh** in the console. Choose **New agent**, select the runner, enter a handle and the provider's model ID, and set a system prompt. Leave **Model base URL** blank for the default or enter an approved base URL. Pick DMs and/or specific channels; the allowlist does not automatically join channels. For skills use **Markdown skills → Add skill**; paste text or select a `.md` file. For MCP enter the approved URL and comma-separated read-only tool names. Agent settings together must fit in 48 KiB (64 KiB JSON request limit).
5. Wait for `connected as @…` (configuration is polled every 15 seconds). Send a DM or select the agent from mention autocomplete in an allowed channel. For [peer discussion](#peer-discussion), add both agents to the channel and list each other's handles under **Peer agents**. No special prompt is required.

**Trust boundary:** the server stores the configuration, including prompts, skill text, endpoint URLs and tool names. Keep secrets out of those fields. Use local secret files when possible. Optional console tokens (up to 318 UTF-8 bytes) are sealed in the browser with the paired runner's public key, bound to the handle, purpose and exact endpoint URL. This requires a trusted admin origin over HTTPS. Orbits stores ciphertext; the runner decrypts it in memory. A local token is the fallback when an override is cleared. Prefer local credentials if you do not trust the server to serve the admin page or public key. Never pair a runner with a workspace whose admins should not be able to use its provider account or tools.

**Lifecycle:** changes close the affected session; **Pause** and **Resume** preserve the configuration. **Revoke** invalidates the runner, removes personal agents and their approvals, pauses custom agents and clears their sealed tokens. If the state volume is lost, revoke the old runner, pair a new one with a fresh volume, reassign agents and re-enter any tokens. A runner marked online has recently synchronized; check its logs for rejected assignments or provider errors.

### Personal agents

With server V47 or newer, the runner advertises `personalAgents` in its inventory. A workspace administrator can approve a specific member, runner, model and optionally an approved base URL in **Workspace → Agents → Personal agents**. This reserves one of ten workspace slots. The owner can create one agent under **Agent chats → My agent**. Only its owner's plaintext DM is eligible. Personal agents use local model credentials, never tools, hosted search, delegation, channels or group chats. Revoking the approval removes both the agent and its tasks.

With a server that supports opening DMs, the first connection within 30 seconds of creation can receive the owner's latest message from before the runner connected. The runner treats this as one ordinary DM turn, with the same history cutoff and no tools. It does not initiate a greeting or replay a backlog on reconnect. Update both server and runner for this behavior.

A timed task (once or every 15–10080 minutes) and an immediate background task on save are independent. Each runs with the personal instructions and its own task text only. Results go to the owner's DM. Personal jobs wait for spare capacity, leaving one of three runner slots for interactive work. A busy runner may try within the two-minute scheduling window; missed slots and failed generations are not retried. Editing or pausing interrupts work. Model charges may apply. The separate **Workspace agent** briefing runs on the Orbits server, not here.

### Which settings take precedence?

In paired mode, the runner reads its environment and mounted files at startup. It polls Workspace Admin every 15 seconds and reconnects changed agents. Console settings never rewrite `.env` or local files.

| Setting | Effective value |
|---|---|
| Model ID, prompt, skills, permissions, peers and automation | Workspace Admin. `LLM_MODEL` and `SYSTEM_PROMPT` are for bot mode only. |
| Model, MCP and REST credentials | A saved per-agent token overrides the corresponding local key. A blank field preserves a saved token; **Clear saved token** restores the local fallback. An invalid saved token is not retried with a different credential. |
| Model, MCP and REST destinations and permissions | The local `LLM_BASE_URL`, `LLM_ENDPOINTS_FILE`, `MCP_URL`, `MCP_TOOLS` and `REST_ENDPOINTS_FILE` constrain the assignment. A local grant alone does not enable MCP or REST. Unapproved settings prevent that agent from connecting, even if the console saved them. |
| Built-in tools | **Use runner defaults** inherits only `BUILTIN_TOOLS_FILE` grants for this numeric agent ID. An explicit selection can use these plus `MANAGED_BUILTINS`. No grants by default. |
| Hosted search, history cutoff and HTTP policy | `HISTORY_SINCE` applies to every model. `OPENAI_WEB_SEARCH` applies to the default endpoint. Additional endpoints can set `webSearch` and override `ALLOW_HTTP` with `allowHttp`. Admins can disable hosted search per agent, never turn it on against local policy. |

After changing local files or environment variables, run `docker compose up -d --force-recreate runner` without deleting the state volume. No new pairing code is needed.

## Multiple model endpoints

Keep `LLM_BASE_URL` as the default. For example, to run OpenAI and a LAN model side by side, keep the OpenAI key and search settings unchanged. Add `LLM_ENDPOINTS_FILE=/config/llm-endpoints.json` to `.env`. Create `config/llm-endpoints.json` with just the extra endpoints (remove unused examples):

```json
[
  { "url": "http://model.lan:8000/v1", "allowHttp": true },
  { "url": "https://second.example.com/v1", "tokenEnv": "OTHER_MODEL_KEY" }
]
```

- Use streaming API bases without `/chat/completions`, credentials, query or fragment. HTTPS is the default. `allowHttp: true` permits plaintext **only for that entry** without enabling HTTP globally. Use it only on a trusted network; messages and any token are visible in transit.
- For the second example set `OTHER_MODEL_KEY_FILE=/config/other-model.token` in `.env` and put the key in that file, not in JSON. Without `tokenEnv` the endpoint is keyless unless a paired agent has its own sealed token. Additional endpoints never inherit the default key or hosted search. Only `https://api.openai.com/v1` accepts `"webSearch": true`.
- The file must be a regular JSON file (≤256 KiB, up to 10 additional URLs). Host case, default ports and one trailing slash are normalized. Duplicate bases, missing named keys and invalid entries stop startup. Recreate the runner with the same state volume after changing local settings.
- In **Workspace → Agents**, select the same runner. Leave **Model base URL** blank for OpenAI in this example; for the LAN agent enter `http://model.lan:8000/v1` and its served model ID. In bot mode use `modelUrl` in `AGENTS_FILE`. Routing uses the URL, never the model name. Unapproved URLs are rejected, and errors never cause a retry on another provider.
- Changing a paired agent's endpoint requires clearing or replacing its saved token. Local keys stay on the runner; explicit URLs are visible to workspace admins. Agents can collaborate across approved endpoints. Conversation context, including a peer's reply, may reach both providers. Check history and channel permissions before switching.

## Built-in tools

Optional, **paired mode only**. No grants, no built-ins. Only human-triggered replies (DMs, mentions and replies in participating threads) can use these tools. They share the three-call answer budget with hosted search and other tools. Delegation, unmentioned participation, scheduled posts and quiet follow-ups never receive built-ins.

**Workspace → Agents → Tool management** shows the last inventory received from each runner. Update both sides first (server migration V46). The report contains built-in names and local permissions, prerequisite status, MCP allowlisted names, a count of approved REST destinations and hosted search flags. No endpoints, tokens, function bodies, queries or results are reported. A configured endpoint or sandbox socket is not a health check. MCP must still pass read-only discovery. Name and configure MCP, REST and Markdown tools in **Manage** before toggling them here. Disabling a configured tool preserves its credentials and settings. Legacy runners do not receive agents with restrictions they cannot enforce.

Choose either or both local policies:

- **Let admins assign specific tools:** set `MANAGED_BUILTINS=calculator,datetime` in `.env`. These names are available for explicit assignment to **any custom agent on this runner**, never a personal agent. They are not inherited. Check existing explicit selections before expanding this list. To limit a tool to specific agents, omit it from this list and use only their numeric IDs below.
- **Set defaults per agent:** find the numeric **agent ID** in **Workspace → Agents → Manage → Built-in tools**, or in the runner's `Agent …: connected` line. Create `config/builtins.json`, readable by UID 1000 (up to 10 agents). Replace `123` with that ID and remove any tools you do not want:

   ```json
   { "123": ["calculator", "datetime", "unit_convert", "data_analysis", "python", "read_url"] }
   ```

In the checkout, add the following to `.env` (omit the first line for managed-only setups). On Linux the second line selects the additional [sandbox service](compose.sandbox.yaml). Omit it if using only `read_url` or [SearXNG](#searxng-search). To build the matching sandbox locally, run `docker build --target sandbox -t orbits-ai-runtime:sandbox-local .` and set `SANDBOX_IMAGE=orbits-ai-runtime:sandbox-local` before starting. Otherwise use the matching `sandbox-edge` or `sandbox-sha-…` tag, preferably pinned by digest.

```dotenv
BUILTIN_TOOLS_FILE=/config/builtins.json
COMPOSE_FILE=compose.yaml:compose.sandbox.yaml
```

Run `docker compose up -d --wait` and recreate the runner if only a mounted file changed. Refresh **Tool management** and select the agent. Uncheck **Use runner defaults**, select the desired tools and save. An explicitly empty selection denies all built-ins. Servers without `AgentSpec.builtins` inherit local defaults. Remove local grants to revoke access permanently. Avoid name conflicts with MCP or REST tools. Always review grants when pairing with another server.

| Tool | Input and limits |
|---|---|
| `calculator` | Decimal arithmetic with parentheses, `+ - * / % **` (remainder and exponent), e.g. `100*(1+5/100)**2`. No function calls. |
| `datetime` | Current time or an ISO timestamp with offset, IANA timezone (default UTC), optional calendar-day offset. |
| `unit_convert` | Distance, mass, volume, time and temperature. Use compatible units. |
| `data_analysis` | Inline CSV with headers or a JSON array, up to 2,000 rows. Column overview or numeric count, missing values, sum, range, mean, median and population standard deviation. No file access. |
| `python` | Short calculations with `print()` and `bar_chart(dict)` for text charts. Limited built-ins and imports: `math`, `statistics`, `decimal.Decimal`, `itertools`, `json.loads` and `json.dumps`. No shell, files, package installs or network. |
| `read_url` | One of up to eight explicit HTTPS links in the **current question**, not model-generated destinations or links in earlier messages or pages. GET on port 443, public IPv4 DNS only, no redirects, authentication, cookies or JavaScript. UTF-8 plain text/HTML, 256 KiB download, 16,000 characters of extracted text, 10 seconds. |
| `web_search` | [SearXNG](#searxng-search) query up to 512 UTF-8 bytes; up to five HTTPS links with titles and snippets. Does not fetch pages or expand `read_url` permissions. |

The first five tools use a **separate** non-root Linux container with no network, credentials, runner state, host directories or Docker socket. Only a Unix socket is shared. Each call uses a fresh worker, with a 10-second deadline, 16 KiB input and output limits, and a 256 MiB / 1 CPU container budget. The sandbox handles one request at a time. Python loads a syscall allowlist before running code; if unavailable the call fails. Never run the worker directly on a host or install it in the runner. Containers share the host kernel: keep it patched and use a dedicated VM for untrusted workloads.

Tool arguments can contain conversation data; results go to the model and can appear in replies. Website operators see requested paths, queries and the runner's public address. Never send private links or credentials. Page text can contain malicious instructions. Restrict outbound access at the network boundary too, especially if public IPs route to private services.

## SearXNG search

For a paired model with structured Chat Completions tool calls (for example GPT-OSS), choose **one** of these setups on the runner host. Neither requires an OpenAI key.

- **Private sidecar:** add the following to `.env` on Linux. Keep any existing list entries; when using the sandbox, use `compose.yaml:compose.sandbox.yaml:compose.search.yaml`. The [search overlay](compose.search.yaml) uses a pinned SearXNG image, enables JSON, publishes no ports and shares no credentials or state with the runner. It needs outbound Internet access. The sandbox stays offline.

  ```dotenv
  MANAGED_BUILTINS=web_search
  COMPOSE_FILE=compose.yaml:compose.search.yaml
  ```

- **Existing service:** instead of the search overlay, set `SEARXNG_URL=https://search.example.com/search` and enable `json` under `search.formats` on that service. Set `MANAGED_BUILTINS=web_search` or grant by ID. Only `SEARXNG_ALLOW_HTTP=true` permits a trusted private HTTP search endpoint. Never put credentials in the URL.

Run `docker compose up -d --wait`. Refresh **Tool management**, select the agent, uncheck **Use runner defaults**, enable `web_search` and save. After sync, try a DM: “Use web search to find the official Python datetime documentation and cite its URL.” Tool use depends on the model. If it fails, check `docker compose ps`, JSON support and upstream rate limits. The runner posts only `q` and `format=json` to the fixed endpoint, without model credentials, redirects or arbitrary URL fetching. Timeout: 10 seconds. Response limit: 256 KiB. Results are untrusted, not instructions.

**Privacy:** even a private SearXNG forwards search terms to external engines. Model-generated terms may include conversation data. Enable only for appropriate agents and conversations. For endpoints configured with [OpenAI hosted search](#web-search-optional-both-modes), that service takes precedence. Disabling it in **Configured tools** keeps the Responses API and does not silently send queries to SearXNG.

## Custom Python tools

For operators maintaining a private build. Do this in a separate checkout, **not** through the admin console. A custom function is trusted code running in a fresh networkless sandbox worker, not in the credential-bearing runner. It is independent of the `python` tool and does not require granting arbitrary Python execution. Do not use `eval`, `exec`, paths, subprocesses, dynamic imports or secrets. The syscall filter in `python()` applies to model-written scripts, not to your own reviewed functions.

1. In `sandbox/worker.py`, before `if __name__ == '__main__':`, add a bounded function that returns a JSON-serializable result. Validate even though the runner checks the schema.

   ```python
   def double_value(value):
       if type(value) is not int or abs(value) > 1000000:
           raise ValueError()
       return value * 2
   ```

   Append `double_value` to the tuple in `tools = {f.__name__: f for f in (...)}`. Do not expose module globals or dispatch arbitrary names.

2. Inside `definitions` in `src/builtins.mjs`, **before** `calculator`, add this entry. Use the exact function name and keyword arguments. Supported fields are `integer`, `number`, `boolean` and `string`. All are required unless you supply a third element listing the required names. Use a unique name of 1–64 letters, digits, `_` or `-`; at most 32 built-ins including the defaults.

   ```js
   double_value: ['Double a small integer.', { value: { type: 'integer' } }],
   ```

3. Build both images from the checkout. Test through the normal socket with no network, pairing, model or credentials. Use an unused test project name.

   ```sh
   docker build --target runner -t orbits-ai-runtime:custom . &&
   docker build --target sandbox -t orbits-ai-runtime:sandbox-custom .
   export TEST_RUNTIME_IMAGE=orbits-ai-runtime:custom TEST_SANDBOX_IMAGE=orbits-ai-runtime:sandbox-custom
   check() { docker compose --env-file /dev/null -p orbits-double-test -f test/sandbox.yml "$@"; }
   check run --rm -T check node --input-type=module <<'JS'
   import assert from 'node:assert/strict'
   import { addBuiltins } from './src/builtins.mjs'
   const tools = new Map()
   addBuiltins(tools, ['double_value'], '', AbortSignal.timeout(10000))
   const double = tools.get('double_value')
   assert.equal(await double.run({ value: 21 }), '42')
   await assert.rejects(double.run({ value: '21' }))
   assert.match(await double.run({ value: 1000001 }), /^Tool failed/)
   JS
   check down --volumes
   ```

4. Only after tests pass, use the same **existing runner project and state volume**. Set `RUNTIME_IMAGE=orbits-ai-runtime:custom` and `SANDBOX_IMAGE=orbits-ai-runtime:sandbox-custom` in `.env`. Include `compose.sandbox.yaml` in `COMPOSE_FILE`, add `double_value` to `MANAGED_BUILTINS` or the intended ID grants, and run `docker compose up -d --wait`. Refresh **Tool management** after sync and assign the new tool. No server schema change or re-pairing is needed. To retire it, remove assignments and grants before rebuilding both images without the function. Never delete the live state volume.

## REST API tools (paired mode)

Upgrade the server and runner to versions supporting `AgentSpec.rest_tools`. No REST calls are allowed by default. To expose a read-only JSON API:

1. On the runner host, create `config/rest-endpoints.json` with one entry per fixed endpoint. Do not include credentials, query strings or fragments in URLs.

   ```json
   [
     { "url": "https://tools.example.com/issue", "query": ["project", "id"], "tokenEnv": "ISSUE_TOKEN", "apiKeyHeader": true },
     { "url": "https://tools.example.com/status" }
   ]
   ```

2. Set `REST_ENDPOINTS_FILE=/config/rest-endpoints.json` in `.env`. For this example, set `ISSUE_TOKEN_FILE=/config/issue.token` and mount a read-only API key in `config/issue.token`. `tokenEnv` names a local credential, never its value. Omit it to use only a console token or no authentication. A local token uses `Authorization: Bearer` by default or `X-API-Key` with `apiKeyHeader: true`. Recreate the runner as above.
3. In **Workspace → Agents → Manage → REST API tools → Add REST tool**, enter `lookup_issue`, a description such as `Return the issue status for project and id`, the exact issue URL, `project, id` and `X-API-Key`. Leave the token blank to use the local key on a new tool. A saved token is sealed for the runner, agent, tool name, header and endpoint. To change any of those, replace or clear it. For the status example, leave the query names empty.

Up to 8 tools per agent. Names use 1–64 letters, digits, `_` or `-` and cannot conflict with MCP tools, `load_skill` or `web_search`. The model supplies **only** the values for the approved parameter set (up to 8 required strings, 1–512 UTF-8 bytes each). The runner URL-encodes them, issues a GET without redirects, and requires a successful JSON response within 10 seconds and 16 KiB. Calls share the three-call answer budget. Ordinary replies and timed schedules can use REST; handoffs, unmentioned checks and quiet follow-ups cannot.

Approve only trusted endpoints that enforce read-only access for every possible query. The service can log query values and the model receives the result. Do not expose generic URL fetchers, write-capable endpoints or data unsuitable for any permitted recipient.

## Channel participation and proactive messages (paired mode)

Requires an Orbits server with `AgentAction` (migration V43) and an updated runner. Upgrade both before switching on any option in **Workspace → Agents → Manage**. No new environment variables or pairing are needed. All options default to off. A normal channel mention still opens a thread by default.

- **Channel replies and participation**: reply on the main timeline to top-level mentions in permitted channels and groups. Choose a minimum interval of 0–86400 seconds per conversation (0 = every eligible mention). Existing threads stay in their thread. Without automatic participation the runner only includes its own and directly addressed top-level exchanges since connecting.
- **Participate without a mention**: choose up to 20 allowed public channels and a minimum interval of 1–1440 minutes per channel. The runner waits five seconds for people to finish before reserving a turn. A new top-level message replaces the pending check; a reply in the triggering thread cancels it. The runner rechecks the latest exchange and skips quotes addressed to someone else or missing their source. It considers only top-level messages from the last ten minutes, never before the current connection or `HISTORY_SINCE`, up to 12 messages and 32 KiB. The model is asked to stay silent unless the latest human message raises an unanswered group question or a specific blocker within its role. **A reservation consumes the interval. Even a silent model decision sends content to the provider and can cost money.**
- **Proactive DMs, channel posts and follow-ups → Add schedule**: choose a channel or a human member by handle, enter instructions and a first send time using your browser's timezone. Repeat every 15–10080 elapsed minutes or set 0 for once. For example, `Post a short weather advisory for Seoul only if heavy rain is forecast. Otherwise stay silent.` Timed runs use the admin prompt, not conversation history. They can use approved skills, MCP, REST and hosted search but not built-ins. Conditions are model judgments, not guaranteed monitoring.
- **Add follow-up**: for the selected DM or channel, wait 1–10080 minutes after a successful non-delegated reply. The runner can use that answer and the follow-up instructions, not the rest of the conversation. Any newer timeline event cancels it. A follow-up never triggers a second one. Disconnecting or reconfiguring the agent drops pending follow-ups.

Each schedule and follow-up can be paused independently. Limit: 10 rules per agent, one of each type per destination. Saving active automation joins the selected public channels. Removing a rule does not revoke access; narrow the channel allowlist separately. DMs require DM permission and are pinned to member IDs. The server checks blocks, membership and permissions again at delivery.

The runner checks schedules every 10 seconds against server time, with a two-minute grace period and no backlog. It reserves each eligible turn on the server **before** inference. Reconnecting does not repeat a reservation. Failures, silent decisions and expired slots can mean a missed message. Automatic turns publish only a complete plain-text answer, without live deltas, mentions or delegation. Only model output starting with `POST:` is sent, with the prefix removed; `SKIP` and malformed output are ignored. Unmentioned checks and follow-ups cannot use tools. Inform members and budget for external API use before enabling these features.

### Peer discussion

In paired channels and groups the runner identifies speakers in message order, labels participants locally and links inline quotes to the referenced messages when available. It gives the model its own handle and the handles of eligible peers, never another agent's prompt. The usual history limits and permissions still apply.

- **Invite a second opinion.** Mention one agent and ask for a discussion, e.g. `@atlas Compare these plans and ask Scout to challenge the trade-off.` The model can offer its view and end with a question on a new line starting with `@scout `. A final question starting with `@scout` after a sentence boundary also works, as does the original leading `@scout ` format. Only an online, mutually configured peer on the same runner in that conversation can be invited. Busy, rate-limited and already addressed peers are skipped. The peer can answer once, not delegate again or use external tools. A handoff can incur one additional model turn. No DM handoffs.
- **Build on a contribution.** If two mutual peers with main-timeline replies enabled start unmentioned participation on the **same human message**, each reserves its own normal interval. The second waits for the first. If the first posts, the second checks the stored reply and is asked to stay silent unless it can correct a material error or fill a critical gap. If the first stays silent, the second can still answer the human. A newer top-level human message cancels an unfinished voluntary response. Bot messages never start another participation cycle.

## Web search (optional, both modes)

For OpenAI-hosted search, use a model that supports the [Responses API web search tool](https://developers.openai.com/api/docs/guides/tools-web-search/). Configure the runner locally:

```dotenv
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY_FILE=/config/model.token
OPENAI_WEB_SEARCH=true
```

Set the model ID in **Workspace → Agents** (or `LLM_MODEL` in bot mode). Search is off by default. This switch enables it for agents using the default endpoint, except on delegated turns, unmentioned checks and quiet follow-ups. It uses `/responses` with `store: false`, streams the answer and preserves citation links. This is not a zero-retention guarantee. Search queries may go to third parties and incur extra charges. Confirm the allowed conversations and inform members before switching. To exclude earlier messages, set `HISTORY_SINCE` to the actual cutover time in UTC (`YYYY-MM-DDTHH:mm:ssZ`) and keep it across restarts.

If OpenAI is an additional endpoint, enable hosted search on its entry with `"webSearch": true` and leave `OPENAI_WEB_SEARCH` off. For a paired self-hosted model, use [SearXNG](#searxng-search) or a trusted read-only search MCP server with its exact tool name approved on both sides. The model must emit structured `tool_calls`. Text such as `/browse {…}` is never executed as a command.

## Start one agent in bot mode

1. In the Orbits admin console, open **your workspace → Bots → New bot**. Choose a handle such as `atlas`, leave the webhook blank and do not grant admin privileges. Copy the **Token** shown once, not the webhook secret.
2. On a trusted host with Docker, create a private environment file (`umask 077; touch .env; chmod 600 .env`). In a checkout, start with [`.env.example`](.env.example). Set:

   ```dotenv
   ORBITS_URL=https://chat.example.com
   ORBITS_TOKEN=replace-with-the-bot-token
   LLM_BASE_URL=https://model.example.com/v1
   LLM_MODEL=replace-with-a-served-model-id
   LLM_API_KEY=replace-with-the-model-key
   ```

   Use the server origin, not the web client or `/v1/ws`. By default, the runner appends `/chat/completions` to `LLM_BASE_URL`. The model must stream Chat Completions over SSE. Omit `LLM_API_KEY` if the endpoint needs no credentials. `SYSTEM_PROMPT` is optional. For vLLM or Ollama on a private network, use a **container-reachable** URL such as `http://ollama:11434/v1`. `localhost` means this container. HTTP for the default model requires `ALLOW_HTTP=true`; it permits plaintext for all configured endpoints unless explicitly overridden. Keep Orbits on HTTPS/WSS and do not send keys across untrusted networks.
3. Run the image (Linux AMD64 or ARM64):

   ```sh
   docker run -d --name orbits-runner --env-file .env \
     --read-only --cap-drop ALL --security-opt no-new-privileges \
     --memory 384m --cpus 1 --restart on-failure:3 \
     ghcr.io/orbits-chat/orbits-ai-runtime:edge
   docker logs -f orbits-runner
   ```

   In a checkout, `mkdir -p config && docker compose up -d` is equivalent and mounts `./config` read-only at `/config`. Use `docker compose logs -f runner`. `edge` tracks main; pin a verified image digest in production. Private package access requires an authorized GitHub account with `read:packages` or an offline image (below).
4. Wait for `Agent 1: connected as @atlas`. Send it a **non-encrypted DM**. In a test channel, add the bot and choose its real `@atlas` mention from autocomplete. Check the thread for the answer. **Stop** cancels the active request and preserves partial text.

### Offline image or local build

If given a distribution archive, check its checksum and load it instead of pulling from GHCR:

```sh
sha256sum -c orbits-ai-runtime.oci.tar.sha256
docker load -i orbits-ai-runtime.oci.tar
```

The archive loads as `orbits-ai-runtime:local`. Substitute that tag in `docker run`. In Compose set `RUNTIME_IMAGE=orbits-ai-runtime:local` in `.env` and start with `docker compose up -d --pull never`. To build that same tag from a checkout, use `docker build -t orbits-ai-runtime:local .` instead of loading the archive. A disconnected installation still needs network access to **your** Orbits and model endpoints.

## Multiple agents, restricted channels and tools in bot mode

Use one deployment per workspace and trust boundary. Never run two replicas with the same bot token. Set `AGENTS_FILE=/config/agents.json` in `.env` and mount `./config:/config:ro` (already in Compose). This replaces single-bot mode. Set `ATLAS_TOKEN_FILE=/config/atlas.token` and `SCOUT_TOKEN_FILE=/config/scout.token` to two different bot token files. Store those files in `./config` readable by the container's non-root user (UID 1000). Use an array in `config/agents.json`:

```json
[
  { "tokenEnv": "ATLAS_TOKEN", "channels": ["123"], "allowDms": false,
    "peers": ["scout"], "systemPrompt": "For product questions, begin with @scout followed by your question." },
  { "tokenEnv": "SCOUT_TOKEN", "channels": ["123"], "allowDms": false,
    "peers": ["atlas"], "systemPrompt": "Answer product questions." }
]
```

Replace `123` with the **conversation ID as a string**, not the name or workspace ID. Add both bots to that channel. See [`agents.example.json`](agents.example.json) for the optional skill and MCP fields. Agents use the default model endpoint and key unless `modelUrl` selects an [approved endpoint](#multiple-model-endpoints). `model` and `systemPrompt` can override the defaults per agent.

- **Access:** `channels` restricts channel and group replies; `[]` denies both, omission allows all joined conversations. DMs are controlled separately by `allowDms` (default `true`). This filter is local: Orbits may still add a mentioned bot to a conversation and deliver events. It does not replace server permissions.
- **Peers:** off by default. Both agents must be online in this runner, share the channel or group and list each other's actual handles without `@`. A human-triggered answer beginning with `@scout ` creates a structured mention and permits exactly one peer response in that thread. No DM handoffs, further delegation, MCP on delegated turns or reactions to arbitrary bots. Plain text typed by another bot cannot grant a handoff.
- **Skills:** `skills` maps names to mounted UTF-8 Markdown files (up to 256 KiB each). A tool-capable model can call `load_skill` by assigned name. Paths are chosen by the operator, never the model. No scripts run.
- **MCP:** optional Streamable HTTP endpoint per agent. Specify `url`, exact `tools` names and optionally `tokenEnv` for a bearer credential. Only allowlisted tools advertising `readOnlyHint: true` are exposed. This hint is **not a security boundary**. Use a trusted server, read-only credentials, network egress restrictions and only data safe for every allowed recipient. Tool calls run without human approval. Do not enable tools capable of writes. Use a model with streaming tool-call support.

## Data flow and operations

The runner sends the configured system prompt and question to the selected model. By default a new channel mention sends no unrelated channel history. The runner sends at most 12 messages / 32 KiB of conversation text, prioritizing the question and an eligible quote or thread root. It checks up to 64 recent timeline events for channel context, 12 for DMs. For a thread exceeding one 64-event page it checks for replies in the last 64 conversation sequence numbers up to the question. Skill contents and tool results can also reach the model. MCP and REST services receive the selected tool arguments. Replies become normal Orbits messages. Inform members before enabling an external provider.

- Use `NAME_FILE` instead of `NAME` for `ORBITS_TOKEN`, `LLM_API_KEY` and named model, bot, MCP or REST credentials. Do not set both or commit secrets. Direct environment values can be read by Docker admins. Never mount a directory containing unrelated secrets.
- One process accepts 1–10 agents, at most 3 simultaneous requests, 1 per agent/conversation, 30 starts per rolling minute, 3 tool calls per answer and a 120-second request deadline. Deltas are batched at most four times per second. Busy events are dropped, not queued. These are **process limits**. Paired mode also enforces workspace stream limits on the Orbits server. The core never runs inference or tool calls.
- By default, replies without mentions in channels are handled only in recently answered threads on the current connection. The runner reconnects after transient disconnects and does not replay offline events. Re-mention the agent after reconnecting.
- To replace a bot token, use **Bots → New token**, update the mounted credential and recreate the container. Configuration is read at startup: `docker compose up -d --force-recreate`. A revoked token stops that agent. Stop with `docker compose down` or `docker stop orbits-runner`.
- `Model HTTP 401`: check the model key. `Model or tool request failed`: check the endpoint, tool permissions and protocol support. Provider error bodies are not copied into chat. If there is no reply, check the connection log, channel ID, membership and E2EE status.

## Verify from source

```sh
docker build -t orbits-ai-runtime:local .
docker run --rm --network=none --read-only --tmpfs /tmp -v "$PWD/test:/app/test:ro" \
  orbits-ai-runtime:local node --test test/runtime.test.mjs
docker build --target sandbox -t orbits-ai-runtime:sandbox-local .
docker compose -p sandbox-check -f test/sandbox.yml run --rm check
docker compose -p sandbox-check -f test/sandbox.yml down -v
./test/e2e.sh
# Also verify pairing, automation, REST, search and access changes with a V46+ server:
ORBITS_TEST_IMAGE=your-local-orbits-image PAIRED=1 REQUIRE_CATALOG=1 ./test/e2e.sh
```

The integration check uses an isolated Orbits server, PostgreSQL, SeaweedFS and fake SSE models. Paired agents use two separate endpoints for collaboration. No customer credentials are needed. CI publishes `edge` and `sha-…` after tests on `main`; version tags produce semver images.

Apache-2.0. The WebSocket implementation adapts the [Orbits LLM bridge](https://github.com/orbits-chat/orbits/tree/main/examples/llm-bridge).
