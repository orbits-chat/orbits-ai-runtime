// SPDX-License-Identifier: Apache-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { config } from '../src/config.mjs'
import { assigned } from '../src/paired.mjs'
import { Runner, Session, target } from '../src/orbits.mjs'
import { answer } from '../src/model.mjs'

const env = { ORBITS_TOKEN: 'bot', ORBITS_URL: 'https://orbits.example', LLM_BASE_URL: 'https://model.example/v1/', LLM_MODEL: 'test' }

test('require explicit endpoints and bot secrets; refuse plaintext by default and fail closed on malformed ACLs', t => {
  const cfg = config(env)
  assert.equal(cfg.agents[0].base, 'https://model.example/v1')
  for (const invalid of [{ ORBITS_URL: 'http://host' }, { LLM_BASE_URL: 'https://user:pw@model' }, { ORBITS_TOKEN: '' }, { ORBITS_TOKEN_FILE: '/none' }]) {
    assert.throws(() => config({ ...env, ...invalid }), /Invalid/)
  }
  const dir = mkdtempSync(`${tmpdir()}/runtime-`)
  t.after(() => rmSync(dir, { recursive: true }))
  const file = `${dir}/agents.json`
  writeFileSync(`${dir}/token`, 'local-bot\n')
  const settings = { ...env, AGENTS_FILE: file, BOT_FILE: `${dir}/token` }
  for (const a of [{ channels: [42] }, { channel: [] }, { allowDms: 'false' }, { mcp: { tools: [] } }]) {
    writeFileSync(file, JSON.stringify([{ tokenEnv: 'BOT', ...a }]))
    assert.throws(() => config(settings))
  }
  writeFileSync(file, JSON.stringify([{ tokenEnv: 'BOT', channels: [] }]))
  assert.equal(config(settings).agents[0].token, 'local-bot')
})

test('paired settings cannot redirect local credentials, enable new MCP tools or read paths', () => {
  const settings = { ...env, RUNNER_MODE: 'paired', MCP_URL: 'https://tools.example/mcp', MCP_TOOLS: 'read' }
  assert.throws(() => config(settings), /paired mode/)
  const { paired } = config({ ...settings, ORBITS_TOKEN: '', LLM_API_KEY: 'local-key' })
  const item = { user: { id: '4', handle: 'atlas', isAgent: true }, revision: '2' }
  const load = spec => assigned(paired, { token: 'runner' }, { ...item, spec: { handle: 'atlas', model: 'test', ...spec } })
  const agent = load({ skills: { review: '/not/a/file' }, mcpUrl: settings.MCP_URL, tools: ['read'] })
  assert.deepEqual(agent.channels, [])
  assert.equal(agent.allowDms, false)
  assert.equal(agent.skills.get('review'), '/not/a/file')
  assert.equal(agent.key, 'local-key')
  assert.equal(agent.mcp.token, undefined)
  for (const spec of [{ modelUrl: 'https://other.example' }, { mcpUrl: settings.MCP_URL, tools: ['write'] },
    { mcpUrl: 'https://other.example', tools: ['read'] }, { modelKey: 'not-a-token' }, { paused: true }]) {
    assert.throws(() => load(spec))
  }
})

test('OpenAI search and provider cutover are operator settings, not workspace-controlled URLs', () => {
  const settings = { ...env, OPENAI_WEB_SEARCH: 'true', HISTORY_SINCE: '2026-01-01T00:00:00Z' }
  assert.throws(() => config(settings), /official OpenAI/)
  settings.LLM_BASE_URL = 'https://api.openai.com/v1/'
  assert.throws(() => config({ ...settings, HISTORY_SINCE: '1' }), /HISTORY_SINCE/)
  assert.equal(config(settings).agents[0].webSearch, true)
  const { paired } = config({ ...settings, RUNNER_MODE: 'paired', ORBITS_TOKEN: '' })
  const item = { user: { isAgent: true, id: '1', handle: 'bot' }, revision: '3', spec: { handle: 'bot', model: 'test' } }
  const agent = assigned(paired, { token: 'runner' }, item)
  assert.ok(agent.webSearch)
  assert.equal(agent.historySince, Date.parse(settings.HISTORY_SINCE))
})

test('old DM and thread events cannot cross a provider cutover, even on the first follow-up', async () => {
  const session = new Session(null, '', { id: '1', historySince: 200, allowDms: true, system: 'prompt' }, new Runner())
  session.ready({ id: '1', handle: 'agent' })
  session.remember({ id: '3', kind: 'DM' })
  const event = (seq, createdAt, text, threadRootSeq) => ({ conversationId: '3', senderId: '2', seq, createdAt,
    plain: { message: { threadRootSeq, content: { text } } } })
  const old = event('1', '199', 'old')
  session.request = async () => ({ events: { events: [old, event('2', undefined, 'unknown'), event('3', '200', 'new')] } })
  const turns = []
  session.reply = async (_id, _root, _stream, messages) => { turns.push(messages.map(m => m.content)) }
  await session.receive(old)
  await session.receive(event('4', '210', 'DM'))
  await session.receive(event('5', '211', 'thread', '1'))
  assert.deepEqual(turns, [['prompt', 'new', 'DM'], ['prompt', 'new', 'thread']])
})

test('channel policy, explicit mentions, participating threads, DM toggle, no ciphertext/self replies', () => {
  const agent = { channels: ['7'], allowDms: false }
  const channel = { id: '7', kind: 'CHANNEL' }
  const event = { senderId: '9', seq: '2', plain: { message: { content: { text: '@bot hello', mentions: [{ userId: '5' }] } } } }
  const pick = (c, e = event) => target(agent, '5', c, e, false)
  assert.equal(pick(channel), '2')
  for (const modified of [{ id: '8' }, { e2ee: true }, { archived: true }, { kind: 'DM' }]) assert.equal(pick({ ...channel, ...modified }), undefined)
  assert.equal(pick(channel, { ...event, senderId: '5' }), undefined)
  assert.equal(pick(channel, { ciphertext: {} }), undefined)
  event.plain.message.content.mentions = []
  event.plain.message.threadRootSeq = '1'
  assert.equal(pick(channel), undefined)
  assert.equal(target(agent, '5', channel, event, true), '1')
})

test('mutual peers only, no new handoff in DMs, blocked channels or unsolicited bot streams', async () => {
  const runner = new Runner()
  const a = new Session(null, '', { peers: ['b'] }, runner)
  const b = new Session(null, '', { peers: [] }, runner)
  a.ready({ handle: 'a', id: '1' })
  b.ready({ handle: 'b', id: '2' })
  const content = { text: '@b task' }
  a.remember({ id: '3', kind: 'CHANNEL' })
  a.handoff(content, '3', '7')
  assert.equal(content.mentions, undefined)
  b.agent.peers.push('a')
  b.agent.channels = ['4']
  a.handoff(content, '3', '7')
  assert.equal(content.mentions, undefined)
  a.remember({ id: '4', kind: 'DM' })
  a.handoff(content, '4', '7')
  assert.equal(content.mentions, undefined)
  await b.receive({ conversationId: '3', seq: '8', senderId: '1', plain: { message: { content, streamId: '99' } } })
  assert.equal(runner.running, 0)
})

test('one budget covers all sessions; no queue when full', () => {
  const r = new Runner()
  assert.deepEqual([r.take(0), r.take(0), r.take(0), r.take(0)], [true, true, true, false])
  r.running = 0
  for (let i = 0; i < 27; i++) { assert.ok(r.take(0)); r.running-- }
  assert.ok(!r.take(59_999))
  assert.ok(r.take(60_000))
})

async function fixture(t, handle) {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    let body = ''
    for await (const part of req) body += part
    handle(req, res, JSON.parse(body))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  return `http://127.0.0.1:${server.address().port}`
}
function stream(res, ...deltas) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const delta of deltas) res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`)
  res.end('data: [DONE]\n\n')
}
const call = name => ({ tool_calls: [{ index: 0, id: 'call', function: { name, arguments: '{}' } }] })
async function complete(agent) {
  let out = ''
  for await (const chunk of answer(agent, [], AbortSignal.timeout(5000), () => {})) out += chunk
  return out
}

test('fake browser commands never leak into deltas or run, including split commands', async t => {
  const base = await fixture(t, (_req, res, body) => {
    if (body.messages.length) return stream(res, { content: ' /br' }, { content: 'owse ' }, { content: '{"query":"test"}' })
    stream(res, { content: '/br' }, { content: 'owser help' })
  })
  const agent = { base, skills: new Map() }
  const parts = []
  for await (const chunk of answer(agent, [{ role: 'user', content: '날씨' }], AbortSignal.timeout(5000), assert.fail)) parts.push(chunk)
  assert.equal(parts.length, 1)
  assert.match(parts[0], /^웹 검색/)
  assert.equal(await complete(agent), '/browser help')
})

function responses(res, ...events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  res.end()
}

test('Responses streams only answer text, reports hosted search, preserves citations and shares the local tool budget', async t => {
  const search = { type: 'web_search_call', id: 'ws', status: 'completed' }
  const reason = { type: 'reasoning', encrypted_content: 'opaque' }
  const fn = { type: 'function_call', call_id: 'skill', name: 'load_skill', arguments: '{"name":"review"}' }
  const base = await fixture(t, (req, res, body) => {
    assert.equal(req.url, '/responses')
    assert.equal(req.headers.authorization, 'Bearer test-key')
    assert.equal(body.store, false)
    assert.equal(body.stream, true)
    assert.equal(body.tools[0].type, 'web_search')
    assert.equal(body.tools[1].name, 'load_skill')
    if (!body.input.length) {
      assert.equal(body.max_tool_calls, 3)
      return responses(res, { type: 'response.output_item.added', item: search },
        { type: 'response.function_call_arguments.delta', delta: fn.arguments },
        { type: 'response.completed', response: { output: [reason, search, fn] } })
    }
    assert.equal(body.max_tool_calls, 1)
    assert.deepEqual(body.input, [reason, search, fn, { type: 'function_call_output', call_id: 'skill', output: 'Check facts' }])
    const text = 'Today: https://weather.example/'
    const annotations = ['https://weather.example/', 'https://source.example/', 'file:///secret'].map(url => ({ type: 'url_citation', url }))
    responses(res, { type: 'response.output_text.delta', delta: text },
      { type: 'response.completed', response: { output: [{ type: 'message', content: [{ text, annotations }] }] } })
  })
  const agent = { base, webSearch: true, key: 'test-key', skills: new Map([['review', 'Check facts']]) }
  let out = '', count = 0
  for await (const chunk of answer(agent, [], AbortSignal.timeout(5000), () => count++)) out += chunk
  assert.equal(out, 'Today: https://weather.example/\nhttps://source.example/')
  assert.equal(count, 2)
})

test('Responses rejects unapproved functions, excess searches, failure events and missing completion', async t => {
  let events = []
  const base = await fixture(t, (_req, res) => responses(res, ...events))
  const agent = { base, webSearch: true, skills: new Map() }
  const completed = output => ({ type: 'response.completed', response: { output } })
  events = [completed([{ type: 'function_call', name: 'browse', call_id: 'fake', arguments: '{}' }])]
  await assert.rejects(complete(agent), /Tool not allowed/)
  events = [completed(Array(4).fill({ type: 'web_search_call' }))]
  await assert.rejects(complete(agent), /Tool limit/)
  events = [{ type: 'response.failed', response: { error: { message: 'secret' } } }]
  await assert.rejects(complete(agent), { message: 'Model stream failed' })
  events = [{ type: 'response.output_text.delta', delta: 'partial' }]
  await assert.rejects(complete(agent), /Incomplete model stream/)
})

test('skill file loads by exact name only; fragmented SSE tool arguments assemble correctly', async t => {
  const base = await fixture(t, (_req, res, body) => {
    assert.equal(body.tools[0].function.name, 'load_skill')
    if (!body.messages.length) return stream(res,
      { tool_calls: [{ index: 0, id: 's', function: { name: 'load_skill', arguments: '{"na' } }] },
      { tool_calls: [{ index: 0, function: { arguments: 'me":"review"}' } }] })
    assert.deepEqual(body.messages.at(-1), { role: 'tool', tool_call_id: 's', content: 'Review the tests' })
    stream(res, { content: 'Done' })
  })
  assert.equal(await complete({ base, skills: new Map([['review', 'Review the tests']]) }), 'Done')
})

test('MCP discovery intersects explicit allowlist with read-only tools and keeps tokens separate', async t => {
  const calls = []
  const base = await fixture(t, (req, res, body) => {
    if (req.url === '/mcp') {
      assert.equal(req.headers.authorization, 'Bearer mcp-test')
      const { id, method, params } = body
      const send = result => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
      if (method === 'initialize') return send({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } })
      if (method === 'notifications/initialized') return res.writeHead(202).end()
      if (method === 'tools/list') return send({ tools: ['read', 'write', 'hidden'].map(name => ({ name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: name !== 'write' } })) })
      assert.equal(method, 'tools/call')
      calls.push(params.name)
      return send({ content: [{ type: 'text', text: 'result' }] })
    }
    assert.equal(req.headers.authorization, 'Bearer model-test')
    assert.deepEqual(body.tools.map(tool => tool.function.name), ['read'])
    if (!body.messages.length) return stream(res, call('read'))
    stream(res, { content: body.messages.at(-1).content })
  })
  const mcp = { url: new URL(base + '/mcp'), token: 'mcp-test', tools: new Set(['read', 'write']) }
  assert.equal(await complete({ base, key: 'model-test', skills: new Map(), mcp }), 'result')
  assert.deepEqual(calls, ['read'])
})

test('after three tool calls the model gets a final answer turn without tools', async t => {
  const base = await fixture(t, (_req, res, body) => {
    if (body.messages.length < 6) return stream(res, call('load_skill'))
    assert.equal(body.tools, undefined)
    stream(res, { content: 'Done' })
  })
  assert.equal(await complete({ base, skills: new Map([['review', 'Review']]) }), 'Done')
})

test('reject invented tools and repeated tool loops, never return upstream response bodies', async t => {
  let mode = 'invented'
  const base = await fixture(t, (_req, res) => {
    if (mode === 'error') return res.writeHead(401).end('sensitive information')
    stream(res, call(mode))
  })
  const agent = { base, skills: new Map([['review', 'review']]) }
  await assert.rejects(complete(agent), /Tool not allowed/)
  mode = 'load_skill'
  await assert.rejects(complete(agent), /Tool limit/)
  mode = 'error'
  await assert.rejects(complete(agent), { message: 'Model HTTP 401' })
})
