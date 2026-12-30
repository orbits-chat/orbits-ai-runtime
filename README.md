# orbits AI runtime

Run AI teammates for [orbits](https://github.com/orbits-chat/orbits) on **your** infrastructure. One container connects out to Orbits, an OpenAI-compatible model and, optionally, a trusted MCP server. No public callback, inbound port, GPU, database or Docker socket is required on the runner. The model runs at the endpoint you choose, not in this image.

**Compatibility:** this version uses the existing Orbits v1 bot protocol. Each agent needs a dedicated workspace bot token, not a personal login, OAuth client or runner registration code. Current clients display `APP`. Configuration and limits live on the runner; this image does not add an Agents tab, a server-side quota or an `AGENT` badge. Encrypted conversations are skipped.

## Start one agent

1. In the Orbits admin console, open **your workspace → Bots → New bot**. Choose a handle such as `atlas`, leave the webhook blank and do not grant admin privileges. Copy the **Token** shown once, not the webhook secret.
2. On a trusted host with Docker, create a private environment file (`umask 077; touch .env; chmod 600 .env`). In a checkout, start with [`.env.example`](.env.example). Set:

   ```dotenv
   ORBITS_URL=https://chat.example.com
   ORBITS_TOKEN=replace-with-the-bot-token
   LLM_BASE_URL=https://model.example.com/v1
   LLM_MODEL=replace-with-a-served-model-id
   LLM_API_KEY=replace-with-the-model-key
   ```

   Use the server origin, not the web client or `/v1/ws`. The runner appends `/chat/completions` to `LLM_BASE_URL`. The model must stream Chat Completions over SSE. Omit `LLM_API_KEY` if the endpoint needs no credentials. `SYSTEM_PROMPT` is optional. For vLLM or Ollama on a private network, use a **container-reachable** URL such as `http://ollama:11434/v1`. `localhost` means this container. HTTP requires `ALLOW_HTTP=true`; it permits plaintext for **all** configured endpoints. Keep Orbits on HTTPS/WSS and do not send keys across untrusted networks.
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

## Multiple agents, restricted channels and tools

Use one deployment per workspace and trust boundary. Never run two replicas with the same bot token. Set `AGENTS_FILE=/config/agents.json` in `.env` and mount `./config:/config:ro` (already in Compose). This replaces single-bot mode. Set `ATLAS_TOKEN_FILE=/config/atlas.token` and `SCOUT_TOKEN_FILE=/config/scout.token` to two different bot token files. Store those files in `./config` readable by the container's non-root user (UID 1000). Use an array in `config/agents.json`:

```json
[
  { "tokenEnv": "ATLAS_TOKEN", "channels": ["123"], "allowDms": false,
    "peers": ["scout"], "systemPrompt": "For product questions, begin with @scout followed by your question." },
  { "tokenEnv": "SCOUT_TOKEN", "channels": ["123"], "allowDms": false,
    "peers": ["atlas"], "systemPrompt": "Answer product questions." }
]
```

Replace `123` with the **conversation ID as a string**, not the name or workspace ID. Add both bots to that channel. See [`agents.example.json`](agents.example.json) for the optional skill and MCP fields. All agents share the configured model endpoint and key; `model` and `systemPrompt` can override the defaults per agent.

- **Access:** `channels` restricts channel and group replies; `[]` denies both, omission allows all joined conversations. DMs are controlled separately by `allowDms` (default `true`). This filter is local: Orbits may still add a mentioned bot to a conversation and deliver events. It does not replace server permissions.
- **Peers:** off by default. Both agents must be online in this runner, share the channel or group and list each other's actual handles without `@`. A human-triggered answer beginning with `@scout ` creates a structured mention and permits exactly one peer response in that thread. No DM handoffs, further delegation, MCP on delegated turns or reactions to arbitrary bots. Plain text typed by another bot cannot grant a handoff.
- **Skills:** `skills` maps names to mounted UTF-8 Markdown files (up to 256 KiB each). A tool-capable model can call `load_skill` by assigned name. Paths are chosen by the operator, never the model. No scripts run.
- **MCP:** optional Streamable HTTP endpoint per agent. Specify `url`, exact `tools` names and optionally `tokenEnv` for a bearer credential. Only allowlisted tools advertising `readOnlyHint: true` are exposed. This hint is **not a security boundary**. Use a trusted server, read-only credentials, network egress restrictions and only data safe for every allowed recipient. Tool calls run without human approval. Do not enable tools capable of writes. Use a model with streaming tool-call support.

## Data flow and operations

The runner sends the configured system prompt and question to the selected model. A new channel mention sends no unrelated channel history. A DM or follow-up can include up to 12 messages / 32 KiB from that DM or thread. Long threads beyond the first 64 events fall back to the current question. Skill contents and tool results can also reach the model. The MCP server receives the selected tool arguments. Replies become normal Orbits messages. Inform members before enabling an external provider.

- Use `NAME_FILE` instead of `NAME` for `ORBITS_TOKEN`, `LLM_API_KEY` and named bot or MCP credentials. Do not set both or commit secrets. Direct environment values can be read by Docker admins. Never mount a directory containing unrelated secrets.
- One process accepts 1–10 agents, at most 3 simultaneous requests, 1 per agent/conversation, 30 starts per rolling minute, 3 tool calls per answer and a 120-second request deadline. Deltas are batched at most four times per second. Busy events are dropped, not queued. These are **process limits**, not global service limits.
- Follow-ups without mentions are handled only in recently answered threads on the current connection. The runner reconnects after transient disconnects and does not replay offline events. Re-mention the agent after reconnecting.
- To replace a bot token, use **Bots → New token**, update the mounted credential and recreate the container. Configuration is read at startup: `docker compose up -d --force-recreate`. A revoked token stops that agent. Stop with `docker compose down` or `docker stop orbits-runner`.
- `Model HTTP 401`: check the model key. `Model or tool request failed`: check the endpoint, tool permissions and protocol support. Provider error bodies are not copied into chat. If there is no reply, check the connection log, channel ID, membership and E2EE status.

## Verify from source

```sh
docker build -t orbits-ai-runtime:local .
docker run --rm --network=none --read-only --tmpfs /tmp -v "$PWD/test:/app/test:ro" \
  orbits-ai-runtime:local node --test test/runtime.test.mjs
./test/e2e.sh
```

The integration check uses an isolated Orbits server, PostgreSQL, SeaweedFS and a fake SSE model. No customer credentials are needed. CI publishes `edge` and `sha-…` after tests on `main`; version tags produce semver images.

Apache-2.0. The WebSocket implementation adapts the [Orbits LLM bridge](https://github.com/orbits-chat/orbits/tree/main/examples/llm-bridge).
