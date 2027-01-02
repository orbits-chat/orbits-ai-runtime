// SPDX-License-Identifier: Apache-2.0
// Runs only in the disposable Compose stack. Use the actual image command and a fake streaming model.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { once } from 'node:events'
import { createPublicKey, publicEncrypt } from 'node:crypto'

const origin = 'http://orbits:8080'
async function until(find, name, timeout = 10_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const result = await find()
    if (result) return result
    await sleep(50)
  }
  throw new Error(`Timed out waiting for ${name}`)
}
async function post(path, body, token, method = 'POST') {
  const res = await fetch(origin + path, { method, headers: { accept: 'application/json', 'content-type': 'application/json',
    ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) })
  const json = await res.json()
  assert.ok(res.ok && !json.error, `${path}: ${json.message ?? json.error?.code ?? res.status}`)
  return json
}
await until(() => fetch(origin + '/health').then(r => r.ok, () => false), 'Orbits', 90_000)
const alice = await post('/v1/auth/signup', { handle: 'alice', email: 'alice@example.test', password: crypto.randomUUID(), displayName: 'Alice' })
const workspace = await post('/v1/workspaces', { name: 'Runtime test' }, alice.token)
const base = `/v1/workspaces/${workspace.id}`
const paired = process.env.PAIRED === '1'
const bot = async handle => post(`${base}/bots`, { handle }, alice.token)
const atlas = !paired && await bot('atlas')
const scout = !paired && await bot('scout')
let botId = atlas?.bot?.user.id, scoutId = scout?.bot?.user.id
const rpc = body => post('/v1/rpc', body, alice.token)
const create = async kind => (await rpc({ createConversation: { workspaceId: workspace.id, kind, name: kind === 'DM' ? '' : 'general', memberIds: kind === 'DM' ? [botId] : [botId, scoutId] } })).conversations.conversations[0].id
const calls = [], automationCalls = [], discussion = []
let proactiveId, proactiveChannel
let lookups = 0, searches = 0, catalog
async function serveModel(req, res) {
  if (req.method === 'GET') {
    assert.equal(req.url, '/v1/issue?id=A%26B')
    assert.equal(req.headers['x-api-key'], 'console-test')
    assert.equal(req.headers.authorization, undefined)
    lookups++
    return res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ready"}')
  }
  let body = ''
  for await (const chunk of req) body += chunk
  if (req.url === '/v1/search') {
    assert.equal(req.method, 'POST')
    assert.equal(req.headers.authorization, undefined)
    assert.equal(req.headers['x-api-key'], undefined)
    assert.equal(body, 'q=public+test&format=json')
    searches++
    return res.writeHead(200, { 'content-type': 'application/json' }).end('{"results":[{"url":"https://example.org/","title":"Example"}]}')
  }
  assert.equal(req.url, '/v1/chat/completions')
  const { messages, stream, model: id, tools } = JSON.parse(body)
  const second = paired && ['scout', 'personal'].includes(id)
  assert.equal(req.socket.localPort, (second ? peerModel : model).address().port)
  assert.equal(req.headers.authorization, second ? undefined : 'Bearer test-model')
  assert.ok(!body.includes('console-test') && !body.includes('local-test'))
  if (id === 'scout') assert.equal(tools, undefined) // delegated turns have no REST access
  assert.equal(stream, true)
  const automation = id === 'nova'
  const participate = messages[1]?.content?.startsWith('Assess this channel transcript,')
  const texts = participate ? JSON.parse(messages[1].content.split('\n')[1]) : messages.slice(1).map(m => m.content)
  const history = [messages[0].content, ...texts.map(text => text?.replace(/^\[#\d+ [^\n]+\]\n/, ''))]
  if (participate) discussion.push({ id, history })
  else if (automation) automationCalls.push(history)
  else calls.push(history)
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const delta = content => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
  if (id === 'personal') {
    assert.equal(tools, undefined)
    assert.equal(messages.length, 2)
    delta(`finished: ${history.at(-1)}`)
  } else if (messages.at(-1).tool_call_id === 'search') {
    assert.match(messages.at(-1).content, /^Untrusted search results/)
    delta(JSON.parse(messages.at(-1).content.split('\n')[1])[0].url)
  } else if (messages.at(-1).role === 'tool') {
    delta(JSON.parse(messages.at(-1).content).status)
  } else if (history.at(-1) === 'search') {
    assert.deepEqual(tools.map(t => t.function.name), ['web_search'])
    const fn = { name: 'web_search', arguments: JSON.stringify({ query: 'public test' }) }
    const call = { index: 0, id: 'search', function: fn }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [call] } }] })}\n\n`)
  } else if (history.at(-1) === 'revoked') {
    assert.equal(tools, undefined)
    delta('no tools')
  } else if (history.at(-1) === 'lookup') {
    assert.equal(tools[0].function.name, 'issue_status')
    const fn = { name: 'issue_status', arguments: JSON.stringify({ id: 'A&B' }) }
    const call = { index: 0, id: 'issue', function: fn }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [call] } }] })}\n\n`)
  } else if (participate) {
    assert.equal(tools, undefined)
    delta(`POST: ${id} ${history.at(-1) === 'Which probe should we check?' ? 'first' : 'second'}`)
  } else if (automation) {
    if (history.at(-1) !== 'question' && history.at(-1) !== '@nova hello') assert.ok(!tools?.some(t => t.function.name === 'web_search'))
    const task = history.at(-1)
    delta(history[0].includes('POST:') ? `POST: ${task}` : `answer: ${task}`)
  } else if (messages.at(-1).content.includes('delegate')) {
    if (id === 'scout') delta('@atlas delegate done')
    else delta(history[0].includes('Available peers: @scout') ? '먼저 제안합니다.\n@scout delegate please' : '@scout delegate please')
  } else {
    delta('안녕')
    await sleep(messages.at(-1).content === 'stop' ? 2000 : 450)
    delta('하세요')
  }
  res.end('data: [DONE]\n\n')
}
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}/v1`
}
const model = createServer(serveModel), peerModel = paired && createServer(serveModel)
const modelUrl = await listen(model), peerUrl = paired && await listen(peerModel)
const restUrl = `${modelUrl}/issue`
if (paired) {
  writeFileSync('/tmp/models.json', JSON.stringify([{ url: peerUrl, allowHttp: true }]))
  writeFileSync('/tmp/endpoints.json', JSON.stringify([{ url: restUrl, query: ['id'], tokenEnv: 'ISSUE_KEY', apiKeyHeader: true }]))
}
const mode = paired ? {
  LLM_ENDPOINTS_FILE: '/tmp/models.json', LLM_API_KEY: 'default-only',
  MANAGED_BUILTINS: 'web_search', SEARXNG_URL: `${modelUrl}/search`, SEARXNG_ALLOW_HTTP: 'true',
  REST_ENDPOINTS_FILE: '/tmp/endpoints.json', ISSUE_KEY: 'local-test',
  RUNNER_MODE: 'paired', RUNNER_STATE_FILE: '/tmp/runner.json',
  RUNNER_CODE: (await post(`${base}/agent-runners`, { name: 'e2e' }, alice.token)).code
} : { AGENTS_FILE: 'test/agents.json', ATLAS_TOKEN: atlas.token, SCOUT_TOKEN: scout.token, LLM_MODEL: 'fake', LLM_API_KEY: 'test-model' }
const runner = spawn(process.execPath, ['src/main.mjs'], { env: { ORBITS_URL: origin, ALLOW_HTTP: 'true', LLM_BASE_URL: modelUrl, ...mode } })
let output = ''
runner.stdout.on('data', b => { output += b })
runner.stderr.pipe(process.stderr)
const client = new WebSocket('ws://orbits:8080/v1/ws', 'orbits.v1.json')
const frames = []
client.onmessage = m => frames.push(JSON.parse(m.data))
const send = async (conversationId, text, threadRootSeq = '0') => {
  const mentions = text.startsWith('@atlas') ? [{ userId: botId, offset: 0, length: 6 }] :
    text.startsWith('@nova') ? [{ userId: proactiveId, offset: 0, length: 5 }] : []
  const r = await rpc({ send: { conversationId, clientMsgId: crypto.getRandomValues(new BigUint64Array(1))[0].toString(),
    plain: { message: { content: { text, mentions }, threadRootSeq } } } })
  return r.sendResult.seq
}
async function reply(conv, root = '0', text = '안녕하세요') {
  const result = await until(() => frames.flatMap(f => f.events?.events ?? []).find(e => e.conversationId === conv && e.senderId === botId && e.plain?.message?.streamId), 'stored reply')
  assert.equal(result.plain.message.threadRootSeq ?? '0', root)
  assert.equal(result.plain.message.content.text, text)
  frames.length = 0
  await sleep(100)
}
try {
  await once(client, 'open')
  client.send(JSON.stringify({ reqId: '1', auth: { token: alice.token, protocolVersion: 1 } }))
  if (paired) {
    await until(() => output.includes('Paired.'), 'runner pairing')
    const registry = await until(async () => {
      const result = await post(`${base}/agents`, undefined, alice.token, 'GET')
      return (result.runners[0].catalog || !process.env.REQUIRE_CATALOG) && result
    }, 'runner inventory')
    const { id, publicKey } = registry.runners[0]
    catalog = registry.runners[0].catalog
    if (catalog) {
      assert.deepEqual(catalog.managed, ['web_search'])
      assert.ok(catalog.ready.includes('web_search'))
      assert.equal(catalog.restEndpoints, 1)
      assert.ok(!JSON.stringify(catalog).includes('http:'))
    }
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' })
    async function add(handle, peer, options = {}) {
      const modelKey = publicEncrypt({ key, oaepHash: 'sha256', oaepLabel: Buffer.from(`orbits-agent-v1:model:${handle}:${modelUrl}`) }, Buffer.from('test-model')).toString('base64')
      const label = `orbits-agent-v1:rest:issue_status:key:${handle}:${restUrl}`
      const sealed = publicEncrypt({ key, oaepHash: 'sha256', oaepLabel: Buffer.from(label) }, Buffer.from('console-test')).toString('base64')
      const restTools = [{ name: 'issue_status', description: 'Check issue status', url: restUrl, query: ['id'], key: sealed, apiKeyHeader: true }]
      const agent = await post(base + '/agents', { handle, runnerId: id, model: handle, modelKey, modelUrl, restTools,
        peers: peer ? [peer] : [], allChannels: true, allowDms: true, ...options }, alice.token)
      assert.ok(agent.user.isAgent)
      return agent.user.id
    }
    botId = await add('atlas', 'scout')
    proactiveChannel = (await rpc({ createConversation: { workspaceId: workspace.id, kind: 'CHANNEL', name: 'briefings' } })).conversations.conversations[0].id
    const participation = { replyInChannel: true, proactiveChannelIds: [proactiveChannel], proactiveIntervalMinutes: 5,
      builtins: catalog ? { enabled: ['web_search'] } : undefined }
    scoutId = await add('scout', 'atlas', { ...participation, peers: ['atlas', 'nova'], modelUrl: peerUrl, modelKey: undefined })
    const startAt = String(Date.now() - 1000)
    proactiveId = await add('nova', 'scout', { ...participation, allChannels: false, channelIds: [proactiveChannel], replyIntervalSeconds: 60,
      schedules: [
        { channelId: proactiveChannel, startAt, prompt: 'daily', repeatMinutes: 1440 },
        { dmHandle: 'alice', startAt, prompt: 'greeting' },
        { dmHandle: 'alice', afterSilenceMinutes: 1, prompt: 'follow up' }
      ] })
  }
  await until(() => frames.some(f => f.ready) && output.includes('connected as @atlas') && output.includes('connected as @scout'), 'authentication', 30_000)
  if (paired) {
    const automatic = text => frames.flatMap(f => f.events?.events ?? []).find(e => e.senderId === proactiveId && e.plain?.message?.content?.text === text)
    const greeting = await until(() => automatic('greeting'), 'new agent-initiated DM', 30_000)
    const daily = await until(() => automatic('daily'), 'scheduled channel post')
    assert.equal(daily.conversationId, proactiveChannel)
    assert.notEqual(greeting.conversationId, proactiveChannel)
    assert.equal(greeting.seq, '1')
    assert.equal(greeting.plain.message.streamId, undefined)
    assert.ok(automationCalls.every(history => history.length === 2))
    await sleep(100)
    await send(proactiveChannel, '@nova hello')
    const main = await until(() => automatic('answer: @nova hello'), 'main timeline mention')
    assert.equal(main.plain.message.threadRootSeq, undefined)
    assert.ok(main.plain.message.streamId)
    await sleep(100)
    await send(proactiveChannel, '@nova too soon')
    await send(proactiveChannel, 'Deployments stall during startup.')
    await sleep(200)
    await send(proactiveChannel, 'Which probe should we check?')
    const contributions = await until(() => {
      const rows = frames.flatMap(f => f.events?.events ?? []).filter(e => e.conversationId === proactiveChannel &&
        /^(nova|scout) (first|second)$/.test(e.plain?.message?.content?.text))
      return rows.length >= 2 && rows
    }, 'complementary contributions')
    assert.equal(discussion.length, 2)
    const [first, second] = discussion
    assert.notEqual(first.id, second.id)
    assert.ok(first.history.includes('answer: @nova hello'))
    assert.deepEqual(first.history.slice(-2), ['Deployments stall during startup.', 'Which probe should we check?'])
    assert.deepEqual(second.history.slice(-2), ['Which probe should we check?', `${first.id} first`])
    assert.ok(second.history[0].includes(`@${first.id}`))
    assert.deepEqual(contributions.map(e => e.plain.message.content.text), [`${first.id} first`, `${second.id} second`])
    assert.ok(contributions.every(e => !e.plain.message.threadRootSeq && !e.plain.message.streamId && !e.plain.message.content.mentions))
    await send(proactiveChannel, 'cooldown')
    await send(greeting.conversationId, 'question')
    await until(() => automatic('answer: question'), 'DM answer')
    await until(() => automatic('follow up'), 'one quiet follow-up', 85_000)
    assert.deepEqual(automationCalls.at(-1).slice(1), ['answer: question', 'follow up'])
    assert.equal(automationCalls.length, 5)
    assert.equal(discussion.length, 2)
    console.log('PASS: automatic enrollment, first DM, scheduled post, main timeline context, coordinated volunteers, cooldowns and quiet follow-up')
    frames.length = 0
  }
  const dm = await create('DM')
  const channel = await create('CHANNEL')
  await send(dm, 'private')
  await reply(dm)
  await send(channel, 'unrelated')
  const root = await send(channel, '@atlas hello')
  await reply(channel, root)
  assert.deepEqual(calls[1].slice(1), ['@atlas hello'])
  await send(channel, 'continue', root)
  await reply(channel, root)
  assert.deepEqual(calls[2].slice(1), ['@atlas hello', '안녕하세요', 'continue'])
  await send(dm, 'stop')
  const { streamDelta } = await until(() => frames.find(f => f.streamDelta), 'live delta')
  client.send(JSON.stringify({ reqId: '2', streamCancel: { conversationId: dm, streamId: streamDelta.streamId } }))
  await reply(dm, '0', '안녕')
  assert.equal(calls.length, 4)
  const handoff = await send(channel, '@atlas delegate')
  const replies = () => frames.flatMap(f => f.events?.events ?? []).filter(e => e.plain?.message?.threadRootSeq === handoff)
  await until(() => replies().length >= 2, 'peer handoff')
  await sleep(400)
  assert.deepEqual(replies().map(e => e.senderId), [botId, scoutId])
  assert.equal(replies()[0].plain.message.content.mentions[0].userId, scoutId)
  assert.equal(replies()[1].plain.message.content.mentions, undefined)
  assert.equal(calls.length, 6)
  if (paired) {
    assert.equal(replies()[0].plain.message.content.mentions[0].offset, Buffer.byteLength('먼저 제안합니다.\n'))
    assert.deepEqual(calls[5].slice(1), ['@atlas delegate', '먼저 제안합니다.\n@scout delegate please'])
    frames.length = 0
    const solo = await rpc({ createConversation: { workspaceId: workspace.id, kind: 'CHANNEL', name: 'solo' } })
    const id = solo.conversations.conversations[0].id
    const question = await send(id, '@atlas delegate')
    await reply(id, question, '@scout delegate please')
    assert.equal(calls.length, 7)
    await send(dm, 'lookup')
    await reply(dm, '0', 'ready')
    assert.equal(lookups, 1)
    if (catalog) {
      const roster = await post(`${base}/agents`, undefined, alice.token, 'GET')
      const atlas = roster.agents.find(a => a.user.id === botId)
      const change = async (revision, enabled) => {
        const before = output.split('connected as @atlas').length
        const saved = await post(`${base}/agents/${botId}/tools`, { revision, builtins: { enabled }, disabledTools: ['issue_status'] }, alice.token, 'PUT')
        assert.equal(saved.spec.restTools[0].key, atlas.spec.restTools[0].key)
        await until(() => output.split('connected as @atlas').length > before, 'permissions synchronized', 30_000)
        return saved.revision
      }
      const revision = await change(atlas.revision, ['web_search'])
      await send(dm, 'search')
      await reply(dm, '0', 'https://example.org/')
      await change(revision, [])
      await send(dm, 'revoked')
      await reply(dm, '0', 'no tools')
      assert.deepEqual([searches, lookups], [1, 1])
      console.log('PASS: inventory, enable search, preserve sealed credentials and revoke access without restarting')
      if (catalog.personalAgents) {
        await post(`${base}/personal-agent-grants`, { handle: 'alice', runnerId: roster.runners[0].id, model: 'personal', modelUrl: peerUrl }, alice.token)
        const personal = await post(`${base}/personal-agent`, { displayName: 'Mine', backgroundTask: 'quick',
          schedule: { prompt: 'scheduled', startAt: String(Date.now()) } }, alice.token, 'PUT')
        const results = () => frames.flatMap(f => f.events?.events ?? []).filter(e => e.senderId === personal.user.id && e.plain?.message)
        await until(() => results().length >= 2, 'personal tasks in one owner DM', 45_000)
        assert.deepEqual(results().map(e => e.plain.message.content.text).sort(), ['finished: quick', 'finished: scheduled'])
        assert.equal(results()[0].conversationId, results()[1].conversationId)
        await post(`${base}/personal-agent-grants/${alice.user.id}`, undefined, alice.token, 'DELETE')
        assert.ok(!(await post(`${base}/agent-chats`, undefined, alice.token, 'GET')).personalAgentAllowed)
        console.log('PASS: personal background and scheduled work, same owner DM, no tools or credentials, expulsion')
      }
    }
    console.log('PASS: cross-endpoint handoff, no shared model key, REST lookup with sealed key and no handoff tool access')
  }
  console.log(`PASS: ${paired ? 'paired agents with sealed keys' : 'legacy bots'}, DM, mention, thread isolation, live delta, Stop, persisted partial answer and one-hop handoff`)
} finally {
  runner.kill()
  client.close()
  for (const server of paired ? [model, peerModel] : [model]) {
    server.close()
    server.closeAllConnections()
  }
}
