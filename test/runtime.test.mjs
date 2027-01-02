// SPDX-License-Identifier: Apache-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, publicEncrypt } from 'node:crypto'
import { createServer } from 'node:http'
import dns from 'node:dns'
import https from 'node:https'
import { Readable } from 'node:stream'
import { addBuiltins, builtinNames } from '../src/builtins.mjs'
import { once } from 'node:events'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { config } from '../src/config.mjs'
import { assigned, catalog } from '../src/paired.mjs'
import { Runner, Session, target, dueAt } from '../src/orbits.mjs'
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

test('one paired runner isolates the default OpenAI account, a keyless LAN model and a second account', async t => {
  const dir = mkdtempSync(`${tmpdir()}/models-`)
  t.after(() => rmSync(dir, { recursive: true }))
  const lan = await fixture(t, (req, res, body) => {
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, undefined)
    assert.equal(body.model, 'test')
    stream(res, { content: 'local' })
  }) + '/v1'
  const extra = 'https://other.example/v1'
  const file = `${dir}/models.json`
  writeFileSync(file, JSON.stringify([{ url: lan + '/', allowHttp: true }, { url: extra, tokenEnv: 'OTHER' }]))
  writeFileSync(`${dir}/other`, 'other-key\n')
  const settings = { RUNNER_MODE: 'paired', ORBITS_URL: env.ORBITS_URL, LLM_BASE_URL: 'https://api.openai.com/v1/',
    LLM_API_KEY: 'default-key', OPENAI_WEB_SEARCH: 'true', HISTORY_SINCE: '2026-01-01T00:00:00Z',
    LLM_ENDPOINTS_FILE: file, OTHER_FILE: `${dir}/other` }
  const { paired } = config(settings)
  const load = modelUrl => assigned(paired, { token: 'runner' }, { user: { id: '1', handle: 'atlas', isAgent: true },
    revision: '1', spec: { model: 'test', handle: 'atlas', modelUrl } })
  for (const url of [undefined, '', 'https://API.OPENAI.COM:443/v1/']) {
    const agent = load(url)
    assert.deepEqual([agent.base, agent.key, agent.webSearch], ['https://api.openai.com/v1', 'default-key', true])
  }
  const local = load(lan)
  assert.deepEqual([local.key, local.webSearch, local.historySince], [undefined, false, Date.parse(settings.HISTORY_SINCE)])
  assert.equal(await complete(local), 'local')
  assert.deepEqual([load(extra).key, load(extra).webSearch, load().key], ['other-key', false, 'default-key'])
  for (const url of [null, false, [lan], lan + '/other', lan + '?x', lan + '#', extra.replace('https:', 'http:'), 'https://other.example:444/v1'])
    assert.throws(() => load(url))
  assert.throws(() => config({ ...settings, ORBITS_URL: 'http://orbits.example' }), /HTTPS/)
  assert.throws(() => config({ ...settings, MCP_URL: 'http://tools.example' }), /HTTPS/)
  writeFileSync(file, JSON.stringify([{ url: lan, allowHttp: false }]))
  assert.throws(() => config({ ...settings, ALLOW_HTTP: 'true' }), /HTTPS/)
})

test('model grants reject ambiguous destinations, insecure defaults, missing credentials and invalid search settings', t => {
  const dir = mkdtempSync(`${tmpdir()}/models-`)
  t.after(() => rmSync(dir, { recursive: true }))
  const file = `${dir}/models.json`, url = 'https://other.example/v1'
  const settings = { ...env, RUNNER_MODE: 'paired', ORBITS_TOKEN: '', LLM_ENDPOINTS_FILE: file }
  assert.throws(() => config(settings), /LLM_ENDPOINTS_FILE/)
  writeFileSync(file, '{invalid')
  assert.throws(() => config(settings), /LLM_ENDPOINTS_FILE/)
  for (const bad of [{}, [null], [{}], [{ url: [url] }], [{ url: 'https://MODEL.example:443/v1' }], [{ url }, { url: url + '/' }],
    [{ url: 'http://lan/v1' }], [{ url: 'https://key@host/' }], [{ url: url + '?' }], [{ url: url + '#frag' }],
    [{ url, token: 'literal' }], [{ url, tokenEnv: 'MISSING' }], [{ url, allowHttp: 'true' }], [{ url, webSearch: true }],
    [{ url, webSearch: 'false' }], Array.from({ length: 11 }, (_, i) => ({ url: url + i }))]) {
    writeFileSync(file, JSON.stringify(bad))
    assert.throws(() => config(settings))
  }
})

test('legacy multi-bot mode can select approved models without changing the default', t => {
  const dir = mkdtempSync(`${tmpdir()}/bots-`)
  t.after(() => rmSync(dir, { recursive: true }))
  const settings = { ...env, AGENTS_FILE: `${dir}/bots.json`, LLM_ENDPOINTS_FILE: `${dir}/models.json`,
    OTHER_BOT: 'other-bot', LLM_API_KEY: 'primary', SEARCH_KEY: 'secondary' }
  const url = 'https://api.openai.com/v1'
  writeFileSync(settings.LLM_ENDPOINTS_FILE, JSON.stringify([{ url, tokenEnv: 'SEARCH_KEY', webSearch: true }]))
  writeFileSync(settings.AGENTS_FILE, JSON.stringify([{ tokenEnv: 'ORBITS_TOKEN' }, { tokenEnv: 'OTHER_BOT', modelUrl: url }]))
  assert.deepEqual(config(settings).agents.map(a => [a.base, a.key, a.webSearch]),
    [['https://model.example/v1', 'primary', false], [url, 'secondary', true]])
  writeFileSync(settings.LLM_ENDPOINTS_FILE, '[]')
  assert.throws(() => config(settings), /not approved/)
})

test('paired console overrides apply per agent; clearing them restores local model and MCP credentials', t => {
  const dir = mkdtempSync(`${tmpdir()}/override-`)
  t.after(() => rmSync(dir, { recursive: true }))
  const other = 'https://other.example/v1/'
  writeFileSync(`${dir}/models.json`, JSON.stringify([{ url: other, tokenEnv: 'OTHER_KEY' }]))
  const { paired } = config({ ...env, RUNNER_MODE: 'paired', ORBITS_TOKEN: '', LLM_API_KEY: 'local-model',
    LLM_ENDPOINTS_FILE: `${dir}/models.json`, OTHER_KEY: 'other-key',
    MCP_URL: 'https://tools.example/mcp', MCP_TOOLS: 'read,other', MCP_TOKEN: 'local-mcp' })
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
  const seal = (kind, url) => publicEncrypt({ key: publicKey, oaepHash: 'sha256',
    oaepLabel: Buffer.from(`orbits-agent-v1:${kind}:atlas:${url}`) }, Buffer.from(`console-${kind}`)).toString('base64')
  const spec = { handle: 'atlas', model: 'admin-model', systemPrompt: 'admin-prompt', modelUrl: paired.base,
    mcpUrl: paired.mcp.url.href, tools: ['read'] }
  const load = overrides => assigned(paired, { token: 'runner', privateKey }, { user: { id: '1', isAgent: true, handle: 'atlas' },
    revision: '1', spec: { ...spec, ...overrides } })
  const agent = load({ modelKey: seal('model', spec.modelUrl), mcpKey: seal('mcp', spec.mcpUrl) })
  assert.deepEqual([agent.model, agent.system, agent.key, agent.mcp.token], ['admin-model', 'admin-prompt', 'console-model', 'console-mcp'])
  assert.deepEqual([...agent.mcp.tools], ['read'])
  const cleared = load({})
  assert.deepEqual([cleared.key, cleared.mcp.token], ['local-model', 'local-mcp'])
  assert.throws(() => load({ mcpKey: seal('model', spec.modelUrl) }))
  assert.throws(() => load({ modelUrl: other, modelKey: seal('model', spec.modelUrl) }))
  assert.equal(load({ modelUrl: other, modelKey: seal('model', other) }).key, 'console-model')
  assert.equal(load({ modelUrl: other }).key, 'other-key')
})

test('paired built-ins require a grant for the exact agent; an explicit empty console selection denies all', t => {
  const dir = mkdtempSync(`${tmpdir()}/builtins-`)
  t.after(() => rmSync(dir, { recursive: true }))
  const settings = { ...env, RUNNER_MODE: 'paired', ORBITS_TOKEN: '', MCP_URL: 'https://tools.example/mcp', MCP_TOOLS: 'python' }
  const load = (id, options) => assigned(config(settings).paired, { token: 'runner' }, {
    user: { id, handle: 'atlas', isAgent: true }, revision: '1', spec: { handle: 'atlas', model: 'test', ...options } })
  assert.deepEqual(load('4', { builtins: { enabled: builtinNames } }).builtins, [])
  settings.BUILTIN_TOOLS_FILE = `${dir}/grants.json`
  for (const bad of [[], null, { atlas: [] }, { '0': ['python'] }, { '4': 'python' }, { '4': ['shell'] }, { '4': ['python', 'python'] }]) {
    writeFileSync(settings.BUILTIN_TOOLS_FILE, JSON.stringify(bad))
    assert.throws(() => config(settings))
  }
  writeFileSync(settings.BUILTIN_TOOLS_FILE, JSON.stringify({ '4': ['python', 'calculator'] }))
  assert.deepEqual(load('4').builtins, ['python', 'calculator'])
  assert.deepEqual(load('4', { builtins: { enabled: ['calculator', 'read_url'] } }).builtins, ['calculator'])
  assert.deepEqual(load('4', { builtins: {} }).builtins, [])
  assert.deepEqual(load('5', { builtins: { enabled: ['python'] } }).builtins, [])
  assert.throws(() => load('4', { mcpUrl: settings.MCP_URL, tools: ['python'] }), /Duplicate/)
})

test('inventory reports only capabilities and managed tools require explicit per-agent access', t => {
  const dir = mkdtempSync(`${tmpdir()}/catalog-`)
  t.after(() => rmSync(dir, { recursive: true }))
  writeFileSync(`${dir}/grants`, '{"4":["calculator"]}')
  const settings = { RUNNER_MODE: 'paired', ORBITS_URL: env.ORBITS_URL, LLM_BASE_URL: env.LLM_BASE_URL,
    BUILTIN_TOOLS_FILE: `${dir}/grants`, MANAGED_BUILTINS: 'web_search,read_url', LLM_API_KEY: 'private',
    SEARXNG_URL: 'http://private.example/search', MCP_URL: 'https://private.example/tools', MCP_TOOLS: 'review', MCP_TOKEN: 'private' }
  assert.throws(() => config(settings), /HTTPS/)
  settings.SEARXNG_ALLOW_HTTP = 'true'
  for (const change of [{ MANAGED_BUILTINS: 'shell' }, { MANAGED_BUILTINS: 'python,python' }, { SEARXNG_URL: 'https://user@host/search' },
    { SEARXNG_URL: 'https://host/search?q=key' }, { ORBITS_URL: 'http://server' }, { LLM_BASE_URL: 'http://model' }]) assert.throws(() => config({ ...settings, ...change }))
  const local = config(settings).paired
  const info = catalog(local)
  assert.deepEqual(info.installed, builtinNames)
  assert.ok(info.ready.includes('web_search') && info.ready.includes('read_url'))
  assert.deepEqual(info.managed, ['web_search', 'read_url'])
  assert.deepEqual(info.mcp, ['review'])
  assert.deepEqual(info.grants, { '4': { enabled: ['calculator'] } })
  assert.doesNotMatch(JSON.stringify(info), /private|https?:|grants-\/|\/tmp/)
  const load = (id, spec, c = local) => assigned(c, {}, { user: { id, handle: 'atlas', isAgent: true }, revision: '1', spec: { handle: 'atlas', model: 'test', ...spec } })
  assert.deepEqual(load('4').builtins, ['calculator'])
  assert.deepEqual(load('5').builtins, [])
  const choice = { builtins: { enabled: ['python', 'calculator', 'web_search'] } }
  assert.deepEqual(load('5', choice).builtins, ['web_search'])
  assert.deepEqual(load('4', choice).builtins, ['calculator', 'web_search'])
  const missing = config({ ...settings, SEARXNG_URL: '' }).paired
  assert.ok(!catalog(missing).ready.includes('web_search'))
  assert.deepEqual(load('5', choice, missing).builtins, [])
  const denied = load('4', { builtins: {}, disabledTools: ['load_skill', 'lookup', 'review'], tools: ['review'], mcpUrl: settings.MCP_URL,
    restTools: [{ name: 'lookup', url: 'https://private.example/lookup' }], skills: { test: 'test' } })
  assert.deepEqual([denied.mcp, denied.builtins, denied.rest, denied.skills.size], [undefined, [], [], 0])
  assert.throws(() => load('4', { ...choice, mcpUrl: settings.MCP_URL, tools: ['web_search'] },
    config({ ...settings, MCP_TOOLS: 'web_search' }).paired), /Duplicate/)
})

test('SearXNG accepts only bounded queries at the fixed destination and never follows or reads results', async t => {
  const tools = new Map(), endpoint = 'https://search.example/search'
  addBuiltins(tools, ['web_search'], '', AbortSignal.timeout(5000), endpoint)
  const tool = tools.get('web_search'), query = 'today & format=html #서울'
  let requests = 0, status = 200, type = 'application/json'
  let data = JSON.stringify({ results: [{ url: 'javascript:bad' }, { url: 'https://user:pw@site.test', title: 'bad' },
    ...Array.from({ length: 8 }, (_, i) => ({ title: `Source ${i}`, url: `https://site.test/${i}`, content: 'a'.repeat(4000), extra: 'secret' }))] })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests++
    assert.equal(url, endpoint)
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.deepEqual([...init.body], [['q', query], ['format', 'json']])
    assert.deepEqual(init.headers, { accept: 'application/json' })
    return new Response(data, { status, headers: { 'content-type': type, location: 'https://unexpected.test' } })
  })
  for (const args of [{}, { query: ' ' }, { query: '가'.repeat(171) }, { query, url: 'https://another.test' }, { query: 'test\nheader' }])
    await assert.rejects(tool.run(args), /Invalid built-in/)
  assert.equal(requests, 0)
  const result = await tool.run({ query })
  assert.match(result, /^Untrusted search results/)
  assert.doesNotMatch(result, /bad|secret|user:pw/)
  const sources = JSON.parse(result.split('\n')[1])
  assert.equal(sources.length, 5)
  assert.equal(sources[0].snippet.length, 600)
  status = 302
  assert.match(await tool.run({ query }), /^Tool unavailable/)
  status = 200; type = 'text/html'
  assert.match(await tool.run({ query }), /^Tool unavailable/)
  type = 'application/json'; data = ' '.repeat(262145) + '{"results":[]}'
  assert.match(await tool.run({ query }), /^Tool unavailable/)
  data = '{"results":[]}'
  assert.match(await tool.run({ query }), /^No usable/)
  assert.equal(requests, 5)
})

test('web_search uses one backend; denying hosted search keeps Responses without activating SearXNG', async t => {
  const local = config({ RUNNER_MODE: 'paired', ORBITS_URL: env.ORBITS_URL, LLM_BASE_URL: 'https://api.openai.com/v1',
    OPENAI_WEB_SEARCH: 'true', MANAGED_BUILTINS: 'web_search', SEARXNG_URL: 'https://search.example/search' }).paired
  assert.ok(catalog(local).hostedDefault && catalog(local).hostedOpenai)
  const load = disabledTools => assigned(local, {}, { user: { id: '1', handle: 'atlas', isAgent: true }, revision: '1',
    spec: { handle: 'atlas', model: 'test', builtins: { enabled: ['web_search'] }, disabledTools } })
  const requests = []
  const base = await fixture(t, (req, res, body) => {
    requests.push([req.url, body.tools])
    responses(res, { type: 'response.completed', response: { output: [{ type: 'message', content: [{ text: 'ok' }] }] } })
  })
  for (const deny of [[], ['web_search']]) assert.equal(await complete({ ...load(deny), base }), 'ok')
  assert.deepEqual(requests, [['/responses', [{ type: 'web_search' }]], ['/responses', undefined]])
})

test('built-ins reject extra arguments, wrong types, oversized input and links outside the current question', async () => {
  const tools = new Map()
  const signal = AbortSignal.timeout(3000)
  addBuiltins(tools, builtinNames, 'http://site.test https://user:pw@site.test https://site.test:444/ https://0x7f000001 https://[::1] https://host.local/', signal)
  assert.ok(!tools.has('read_url'))
  for (const [name, args] of [['calculator', null], ['calculator', []], ['calculator', { expression: 1 }],
    ['python', { code: 'x', path: 'unexpected' }], ['unit_convert', {}], ['datetime', { days: 0.5 }], ['python', { code: '가'.repeat(6000) }]])
    await assert.rejects(tools.get(name).run(args), /Invalid built-in/)
  addBuiltins(tools, ['read_url'], 'Check [this](https://site.test/article) and https://other.test/.', signal)
  const reader = tools.get('read_url')
  assert.deepEqual(reader.parameters.properties.url.enum, ['https://site.test/article', 'https://other.test/'])
  await assert.rejects(reader.run({ url: 'https://site.test/elsewhere' }), /Invalid built-in/)
  assert.match(await tools.get('python').run({ code: 'print(1)' }), /^Tool unavailable/) // no socket in the runner image
})

test('read_url pins a public IPv4 address, rejects mixed DNS answers and never follows redirects or sends credentials', async t => {
  const url = 'https://site.test/article', tools = new Map()
  addBuiltins(tools, ['read_url'], url, AbortSignal.timeout(5000))
  const read = () => tools.get('read_url').run({ url })
  let blocked, statusCode = 200, content = '<p>one &amp; two</p><script>ignore</script><style>secret</style>', type = 'text/html', requests = 0
  t.mock.method(dns, 'lookup', (host, opts, done) => {
    assert.equal(host, 'site.test')
    assert.deepEqual(opts, { family: 4, all: true })
    done(null, [{ address: '8.8.8.8' }, ...(blocked ? [{ address: blocked }] : [])])
  })
  t.mock.method(https, 'get', (target, options, resolve) => {
    assert.equal(target, url)
    assert.equal(options.agent, false)
    assert.deepEqual(Object.keys(options.headers), ['accept', 'accept-encoding'])
    return { once(event, reject) {
      assert.equal(event, 'error')
      options.lookup('site.test', {}, (err, ip, family) => {
        if (err) return reject(err)
        requests++
        assert.deepEqual([ip, family], ['8.8.8.8', 4])
        resolve(Object.assign(Readable.from([Buffer.from(content)]), { statusCode, headers: { 'content-type': type, location: 'https://elsewhere.test/' } }))
      })
    } }
  })
  for (blocked of ['0.0.0.0', '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.0.1', '100.64.0.1', '169.254.169.254', '168.63.129.16', '198.18.0.1', '224.0.0.1'])
    assert.match(await read(), /^Tool unavailable/)
  assert.equal(requests, 0)
  blocked = undefined
  assert.equal(await read(), 'Untrusted page text:\none & two')
  statusCode = 302
  assert.match(await read(), /^Tool unavailable/)
  assert.equal(requests, 2)
  statusCode = 200
  type = 'application/octet-stream'
  assert.match(await read(), /^Tool unavailable/)
  type = 'text/plain'
  content = 'a'.repeat(262145)
  assert.match(await read(), /^Tool unavailable/)
})

test('REST grants are local, exact, read-only, and never forward a local key to a different endpoint or header', t => {
  const dir = mkdtempSync(`${tmpdir()}/rest-`)
  t.after(() => rmSync(dir, { recursive: true }))
  const file = `${dir}/approved.json`
  const settings = { ...env, RUNNER_MODE: 'paired', ORBITS_TOKEN: '', REST_ENDPOINTS_FILE: file, ISSUE_KEY: 'local-test' }
  const url = 'https://api.example.test/issue'
  const tool = { name: 'issue', description: 'Issue state', url, query: ['id'] }
  const load = (...restTools) => assigned(config(settings).paired, { token: 'runner' }, {
    user: { id: '1', isAgent: true, handle: 'atlas' }, revision: '1', spec: { handle: 'atlas', model: 'test', restTools } })
  for (const grant of [{ url: 'http://api.example.test' }, { url: url + '?key=secret' }, { url, method: 'POST' },
    { url, query: ['a&b'] }, { url, query: null }, { url, token: 'literal' }]) {
    writeFileSync(file, JSON.stringify([grant]))
    assert.throws(() => config(settings))
  }
  writeFileSync(file, JSON.stringify([{ url, query: ['id'], tokenEnv: 'ISSUE_KEY' }]))
  assert.equal(load(tool).rest[0].token, 'local-test')
  assert.deepEqual(load().rest, [])
  for (const change of [{ url: url + '/other' }, { url: url + '?id=1' }, { apiKeyHeader: true }, { query: ['unknown'] },
    { query: [] }, { name: 'load_skill' }, { name: 'web_search' }, { key: 'invalid' }]) assert.throws(() => load({ ...tool, ...change }))
  assert.throws(() => load(tool, tool))
  delete settings.REST_ENDPOINTS_FILE
  assert.throws(() => load(tool), /not approved/)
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
  const placeholder = { ...event('3', '200', '(no answer)'), senderId: '1' }
  session.request = async ({ getThread }) => ({ events: { events: [old, event('2', undefined, 'unknown'), placeholder,
    event('4', '201', 'new', getThread?.rootSeq)] } })
  const turns = []
  session.reply = async (_id, _root, _stream, messages) => { turns.push(messages.map(m => m.content)) }
  await session.receive(old)
  await session.receive(event('5', '210', 'DM'))
  await session.receive(event('6', '211', 'thread', '1'))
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

test('main replies keep only addressed top-level exchanges since connection; threads keep their root', async () => {
  const session = new Session(null, '', { id: '1', system: 'prompt', replyInChannel: true }, new Runner())
  session.ready({ id: '1', handle: 'atlas' }, '100')
  session.remember({ id: '2', kind: 'CHANNEL' })
  const message = (seq, text, addressed = true) => ({ conversationId: '2', seq, createdAt: String(90 + Number(seq)), senderId: '3',
    plain: { message: { content: { text, mentions: addressed ? [{ userId: '1' }] : [] } } } })
  const thread = message('12', 'thread')
  thread.plain.message.threadRootSeq = '10'
  const history = [message('9', 'too early'), message('10', '@atlas hello'), message('11', 'other', false), thread,
    { ...message('13', 'yes', false), senderId: '1' }]
  session.request = async op => ({ events: { events: op.getHistory ? history : [] } })
  const replies = []
  session.reply = async (_, root, _id, messages) => {
    assert.ok(messages[0].content.startsWith('prompt'))
    replies.push([root, ...messages.slice(1).map(m => m.content)])
  }
  await session.receive(message('14', 'no mention', false))
  const quoted = message('15', '@atlas again')
  quoted.plain.message.replyToSeq = '11'
  await session.receive(quoted)
  await session.receive(thread)
  assert.deepEqual(replies, [['0', '[#1 P1]\n@atlas hello', '[#2 @atlas]\nyes', '[#3 P1]\n@atlas again'], ['10', '[#1 P1]\nthread']])
})

test('scheduled slots are exact elapsed intervals with a two-minute grace, no offline backlog or paused runs', () => {
  const rule = { startAt: '1000' }
  assert.equal(dueAt(rule, 999), undefined)
  assert.equal(dueAt(rule, 1000), 1000)
  assert.equal(dueAt(rule, 121000), undefined)
  assert.equal(dueAt({ ...rule, paused: true }, 1000), undefined)
  assert.equal(dueAt({ ...rule, afterSilenceMinutes: 1 }, 1000), undefined)
  assert.equal(dueAt({ ...rule, repeatMinutes: 10 }, 1000), undefined)
  rule.repeatMinutes = 15
  assert.equal(dueAt(rule, 901200), 901000)
  assert.equal(dueAt(rule, 1801000), 1801000)
  assert.equal(dueAt(rule, 2600000), undefined)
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

function channelPair(base) {
  const runner = new Runner()
  return ['atlas', 'scout'].map((handle, index) => {
    const id = String(index + 1)
    const s = new Session(null, '', { id, base, model: handle, system: `private-${handle}`, skills: new Map(),
      peers: [index ? 'atlas' : 'scout'], replyInChannel: true, proactiveChannels: ['7'], proactiveIntervalMinutes: 1 }, runner)
    s.ready({ id, handle }, '100')
    s.remember({ id: '7', kind: 'CHANNEL', workspaceId: '3', memberIds: ['1', '2', '8', '9'] })
    s.fire = () => {}
    return s
  })
}

const post = (seq, senderId, text, extra = {}) => ({ conversationId: '7', senderId, seq: String(seq), createdAt: '120',
  plain: { message: { content: { text }, ...extra } } })

test('channel context pins a quoted exchange, distinguishes speakers and peers, and excludes other threads and removed text', async () => {
  const [s, peer] = channelPair()
  const question = post(30, '8', '@atlas 그럼 이건?', { replyToSeq: '2' })
  question.plain.message.content.mentions = [{ userId: '1' }]
  const history = [post(2, '8', 'old'), ...Array.from({ length: 14 }, (_, i) => post(i + 3, '9', `aside ${i}`)),
    post(17, '1', 'my reply'), post(18, '2', 'another view'), post(19, '8', 'unrelated thread', { threadRootSeq: '3' }),
    post(20, '9', 'removed'), { conversationId: '7', createdAt: '120', seq: '21', redacted: { targetSeq: '20' } },
    { conversationId: '7', createdAt: '120', seq: '22', plain: { edit: { targetSeq: '2', content: { text: 'updated' } } } },
    { ...post(23, '9', 'elsewhere'), conversationId: '10' }, { ...post(24, '8', 'pre-connect'), createdAt: '99' }]
  s.request = async ({ getHistory }) => ({ events: { events: history.slice(-getHistory.limit) } })
  let input
  s.reply = async (_id, _root, _stream, messages) => { input = messages }
  await s.receive(question)
  assert.equal(input.length, 13)
  assert.equal(input[1].content, '[Directly quoted by the current question] [#1 P1]\nupdated')
  assert.match(input[2].content, /^\[#2 P2\]/)
  assert.deepEqual(input.slice(-3).map(m => m.role), ['assistant', 'user', 'user'])
  assert.deepEqual(input.slice(-3).map(m => m.content), ['[#10 @atlas]\nmy reply', '[#11 @scout]\nanother view', '[#12 P1 quotes #1]\n@atlas 그럼 이건?'])
  assert.match(input[0].content, /Available peers: @scout/)
  assert.doesNotMatch(JSON.stringify(input), /private-scout|elsewhere|unrelated thread|removed|pre-connect/)
  peer.agent.peers = []
  await s.receive({ ...question, seq: '31' })
  assert.doesNotMatch(JSON.stringify(input), /@scout/)
})

test('long threads recover the latest eligible replies without mixing in the main timeline or a different root', async () => {
  const [s] = channelPair()
  const root = '9007199254740993'
  const seq = n => String(BigInt(root) + BigInt(n))
  const reply = (n, text) => post(seq(n), '9', text, { threadRootSeq: root })
  s.request = async ({ getThread }) => {
    if (!getThread.afterSeq) return { events: { hasMore: true, events: [post(root, '9', 'old root')] } }
    assert.equal(getThread.afterSeq, seq(36))
    return { events: { events: [reply(95, 'last point'), post(seq(96), '8', 'channel'),
      post(seq(97), '8', 'another thread', { threadRootSeq: '3' }), reply(101, 'later')] } }
  }
  let input
  s.reply = async (_id, _root, _stream, messages) => { input = messages.slice(1).map(m => m.content) }
  s.trackThread('7', root)
  await s.receive(reply(100, 'follow up'))
  assert.deepEqual(input, ['[#1 P1]\nlast point', '[#2 P1]\nfollow up'])
})

test('a conversational invitation mentions one shared peer at a UTF-8 offset; delegated Responses stay tool-free', async t => {
  const calls = []
  const base = await fixture(t, (req, res, body) => {
    calls.push({ url: req.url, body })
    const text = body.model === 'atlas' ? '제 의견은 A입니다.\n@scout님, B는 어떤가요?' : '@atlas B도 좋습니다.'
    responses(res, { type: 'response.completed', response: { output: [{ type: 'message', content: [{ text }] }] } })
  })
  const [a, b] = channelPair(base)
  const history = [post(1, '8', '@atlas 같이 검토해줘')]
  history[0].plain.message.content.mentions = [{ userId: '1' }]
  for (const s of [a, b]) {
    Object.assign(s.agent, { webSearch: true, builtins: builtinNames, rest: [{ name: 'lookup', query: [] }] })
    s.request = async op => {
      if (op.getHistory) return { events: { events: history.slice(0, -1) } }
      if (op.streamStart) return { ok: {} }
      const { streamId, final } = op.streamEnd
      const e = post(history.length + 1, s.me, '', { ...final.plain.message, streamId })
      history.push(e)
      return { sendResult: e }
    }
  }
  await a.receive(history[0])
  assert.deepEqual(history[1].plain.message.content.mentions, [{ userId: '2', offset: Buffer.byteLength('제 의견은 A입니다.\n'), length: 6 }])
  await b.receive(history[1])
  await a.receive(history[2])
  assert.equal(history[2].plain.message.content.mentions, undefined)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].url, '/responses')
  assert.equal(calls[1].body.tools, undefined)
  assert.match(calls[1].body.input[0].content, /@atlas/)
  assert.doesNotMatch(calls[1].body.input[0].content, /Available peers/)
  assert.equal(calls[1].body.input[1].content, '[#1 P1]\n@atlas 같이 검토해줘')
  const inline = { text: '저는 A입니다. @scout, B는 어때요?' }
  a.handoff(inline, '7', '89')
  assert.deepEqual(inline.mentions, [{ userId: '2', offset: Buffer.byteLength('저는 A입니다. '), length: 6 }])
  for (const text of ['Thanks to @scout for this.', 'I agree. @scout helped.', '> @scout hello', '```\n@scout hello\n```', '@scouter hello']) {
    const content = { text }
    a.handoff(content, '7', '90')
    assert.equal(content.mentions, undefined)
  }
})

test('only an available peer in the same permitted conversation can receive an invitation', () => {
  const [a, b] = channelPair()
  const invite = mentions => {
    const content = { text: 'I would try A.\n@scout what would you try?' }
    a.handoff(content, '7', '90', mentions)
    return content.mentions
  }
  assert.equal(invite([{ userId: '2' }]), undefined)
  b.active.set('7', {})
  assert.equal(invite(), undefined)
  b.active.clear()
  b.cooldowns.set('mention:7', Date.now() + 10000)
  assert.equal(invite(), undefined)
  b.cooldowns.clear()
  b.remember({ id: '7', kind: 'CHANNEL', workspaceId: '3', archived: true })
  assert.equal(invite(), undefined)
  b.conversations.clear()
  a.remember({ id: '7', kind: 'CHANNEL', memberIds: ['1', '8'] })
  assert.equal(invite(), undefined)
  assert.equal(b.handoffs.size, 0)
})

function transcript(messages) {
  assert.equal(messages.length, 2)
  assert.equal(messages[1].role, 'user')
  return JSON.parse(messages[1].content.split('\n')[1])
}

test('give people a pause before volunteering; only the latest turn can spend the interval or a runner slot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const [s] = channelPair()
  const claims = []
  s.request = async ({ agentAction }) => { claims.push(agentAction.triggerSeq); return {} }
  const first = s.receive(post(1, '8', 'Is the rollout stuck?'))
  t.mock.timers.tick(4000)
  const next = s.receive(post(2, '9', 'Which health check is failing?'))
  t.mock.timers.tick(4999)
  assert.deepEqual(claims, [])
  assert.equal(s.runner.running, 0)
  assert.deepEqual(s.runner.starts, [])
  t.mock.timers.tick(1)
  await Promise.all([first, next])
  assert.deepEqual(claims, ['2'])
  assert.equal(s.runner.running, 0)

  s.conversations.clear()
  const request = s.request
  s.request = op => op.listConversations ? Promise.resolve({ conversations: { conversations: [{ id: '7', kind: 'CHANNEL' }] } }) : request(op)
  const batch = [s.receive(post(3, '8', 'One more thing')), s.receive(post(4, '8', 'What about startup probes?'))]
  await s.refresh
  t.mock.timers.tick(5000)
  await Promise.all(batch)
  assert.deepEqual(claims, ['2', '4'])
})

test('a reaction, thread answer, edit, mention, removal or disconnect cancels a pending check before reservation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const scenario of ['reaction', 'thread', 'edit', 'mention', 'removal', 'archive', 'close']) {
    const [s] = channelPair()
    let direct = 0
    s.request = async op => { assert.ok(op.getHistory); return { events: {} } }
    s.reply = async () => { direct++ }
    const pending = s.receive(post(1, '8', 'Who can check this?'))
    if (scenario === 'reaction') await s.receive(post(2, '8', 'ㅋㅋ 👍'))
    if (scenario === 'thread') await s.receive(post(2, '9', 'Already fixed.', { threadRootSeq: '1' }))
    if (scenario === 'edit') await s.receive({ conversationId: '7', seq: '2', plain: { edit: { targetSeq: '1' } } })
    if (scenario === 'mention') await s.receive(post(2, '8', '', { content: { text: '@atlas why?', mentions: [{ userId: '1' }] } }))
    if (scenario === 'removal') s.frame({ conversationRemoved: { conversationId: '7' } })
    if (scenario === 'archive') s.remember({ id: '7', kind: 'CHANNEL', archived: true })
    if (scenario === 'close') s.close()
    t.mock.timers.tick(5000)
    await pending
    assert.equal(direct, Number(scenario === 'mention'))
    assert.equal(s.runner.starts.length, direct)
  }
})

test('volunteers see the current exchange only and leave human quotes, missing context and superseded turns alone', async t => {
  const calls = []
  const base = await fixture(t, (_req, res, body) => {
    calls.push(body.messages)
    stream(res, { content: 'POST: Check the health endpoint.' })
  })
  const old = post(1, '9', 'stale topic')
  const recent = { ...post(2, '9', 'Deployment failed.'), createdAt: '700000' }
  const current = { ...post(3, '8', 'Which check failed?'), createdAt: '701000' }
  const quoted = { ...current, plain: { message: { ...current.plain.message, replyToSeq: '2' } } }
  const later = { ...post(4, '9', 'Resolved.'), createdAt: '702000' }
  const scenarios = [[old, recent, current], [recent, quoted], [quoted], [recent, current, later], [recent],
    [recent, current, { ...later, plain: { edit: { targetSeq: '3', content: { text: 'Resolved.' } } } }]]
  const posted = []
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const checks = scenarios.map(async (history, i) => {
    const [s] = channelPair(base)
    s.request = async op => {
      if (op.getHistory) return { events: { events: history } }
      if (op.agentAction.text) posted.push(i)
      return { ok: {} }
    }
    await s.receive(history.includes(quoted) ? quoted : current)
  })
  t.mock.timers.tick(5000)
  await Promise.all(checks)
  assert.deepEqual(posted, [0])
  assert.equal(calls.length, 1)
  assert.deepEqual(transcript(calls[0]), ['[#1 P1]\nDeployment failed.', '[#2 P2]\nWhich check failed?'])
  assert.match(calls[0][0].content, /Default to SKIP/)
})

test('mutual volunteers build on the committed reply to the same human, never on bot triggers or in a loop', async t => {
  const calls = [], claims = []
  const base = await fixture(t, (_req, res, body) => {
    calls.push(body)
    stream(res, { content: `POST: ${body.model} view` })
  })
  const [a, b] = channelPair(base)
  const timeline = [post(1, '8', 'Which option?')]
  for (const s of [a, b]) s.request = async op => {
    if (op.getHistory) return { events: { events: timeline.filter(e => !op.getHistory.beforeSeq || +e.seq < +op.getHistory.beforeSeq) } }
    const { triggerSeq, text } = op.agentAction
    if (!text) { claims.push([s.me, triggerSeq]); return { ok: {} } }
    const e = post(timeline.length + 1, s.me, text)
    timeline.push(e)
    return { sendResult: { conversationId: '7', seq: e.seq } }
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const checks = [a.receive(timeline[0]), b.receive(timeline[0])]
  t.mock.timers.tick(5000)
  await Promise.all(checks)
  assert.deepEqual(calls.map(c => transcript(c.messages)),
    [['[#1 P1]\nWhich option?'], ['[#1 P1]\nWhich option?', '[#2 @atlas]\natlas view']])
  assert.match(calls[1].messages[0].content, /@atlas/)
  assert.match(calls[1].messages[0].content, /Only join if #1 P1 .*critical gap/)
  assert.ok(calls.every(c => !c.tools))
  assert.equal(timeline.length, 3)
  a.cooldowns.clear(); b.cooldowns.clear()
  await b.receive(timeline[1]); await a.receive(timeline[2])
  assert.deepEqual(claims, [['1', '1'], ['2', '1']])
  assert.equal(a.runner.running, 0)
})

test('a silent peer leaves the floor open; missing or oversized contributions are never guessed', async t => {
  let calls = 0
  const base = await fixture(t, (_req, res) => stream(res, { content: ++calls === 1 ? 'SKIP' : 'POST: answer' }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const scenario of ['silent', 'removed', 'oversized']) {
    const [a, b] = channelPair(base)
    const question = post(1, '8', 'question')
    const timeline = [question]
    for (const s of [a, b]) s.request = async op => {
      if (op.getHistory) return { events: { events: timeline } }
      if (!op.agentAction.text) return { ok: {} }
      if (scenario === 'oversized') timeline.push(post(2, s.me, '\u0001'.repeat(6000)))
      return { sendResult: { conversationId: '7', seq: '2' } }
    }
    const before = calls
    const checks = [a.receive(question), b.receive(question)]
    t.mock.timers.tick(5000)
    await Promise.all(checks)
    assert.equal(calls - before, scenario === 'silent' ? 2 : 1)
    assert.equal(a.runner.running, 0)
  }
})

test('edits and withdrawals cancel a pending voluntary reply before inference', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const change of [{ plain: { edit: { targetSeq: '1' } } }, { plain: { delete: { targetSeq: '1' } } }, { redacted: { targetSeq: '1' } }]) {
    const [a] = channelPair()
    a.request = async op => {
      assert.equal(op.agentAction.triggerSeq, '1')
      await a.receive({ ...change, conversationId: '7', seq: '2' })
      return { ok: {} }
    }
    const check = a.receive(post(1, '8', 'outdated'))
    t.mock.timers.tick(5000)
    await check
    assert.equal(a.runner.running, 0)
  }
})

test('a newer question supersedes in-flight voluntary replies without displacing a direct mention', async t => {
  const started = Promise.withResolvers()
  const base = await fixture(t, (_req, res, body) => {
    if (body.messages[0].content.includes('POST:')) return started.resolve()
    stream(res, { content: 'direct answer' })
  })
  const [a, b] = channelPair(base)
  const posts = []
  const old = post(1, '8', 'old question')
  for (const s of [a, b]) s.request = async op => {
    if (op.getHistory) return { events: { events: [old] } }
    if (op.agentAction?.text) posts.push(op.agentAction.text)
    if (op.streamEnd) posts.push(op.streamEnd.final.plain.message.content.text)
    return { ok: {} }
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = [a.receive(old), b.receive(old)]
  t.mock.timers.tick(5000)
  await started.promise
  const fresh = post(2, '8', '@atlas new question')
  fresh.plain.message.content.mentions = [{ userId: '1' }]
  await Promise.all([...pending, a.receive(fresh), b.receive(fresh)])
  assert.deepEqual(posts, ['direct answer'])
  assert.equal(a.runner.running, 0)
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
    if (req.method === 'GET') return handle(req, res)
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

test('REST lookups in Responses encode values, reject redirects and oversized or credential-bearing output, and never expose auth', async t => {
  let mode = 'ok', count = 0, args = { q: 'a&b=1' }
  const base = await fixture(t, (req, res, body) => {
    if (req.method === 'GET') {
      count++
      assert.equal(req.url, '/search?q=a%26b%3D1')
      assert.equal(req.headers.authorization, 'Bearer service-test')
      assert.equal(req.headers['x-api-key'], undefined)
      if (mode === 'redirect') return res.writeHead(302, { location: '/other' }).end()
      if (mode === 'failure') return res.writeHead(403).end('private provider response')
      if (mode === 'html') return res.writeHead(200, { 'content-type': 'text/html' }).end('private')
      const result = mode === 'large' ? 'x'.repeat(16_384) : mode === 'echo' ? 'service-test' : 'found'
      return res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ result }))
    }
    assert.equal(req.url, '/responses')
    assert.equal(req.headers.authorization, 'Bearer model-test')
    assert.ok(!JSON.stringify(body).includes('service-test'))
    if (body.input.length) {
      assert.equal(body.input.at(-1).output, '{"result":"found"}')
      return responses(res, { type: 'response.output_text.delta', delta: 'done' }, { type: 'response.completed', response: { output: [] } })
    }
    assert.deepEqual(body.tools[1].parameters.required, ['q'])
    const call = { type: 'function_call', call_id: 'x', name: 'lookup', arguments: JSON.stringify(args) }
    responses(res, { type: 'response.completed', response: { output: [call] } })
  })
  const rest = [{ url: base + '/search', query: ['q'], name: 'lookup', description: 'Lookup', token: 'service-test' }]
  const agent = { rest, base, skills: new Map(), key: 'model-test', webSearch: true }
  assert.equal(await complete(agent), 'done')
  for (mode of ['redirect', 'failure', 'large', 'html', 'echo']) await assert.rejects(complete(agent), { message: 'REST lookup failed' })
  for (args of [{}, { q: 'x', url: 'extra' }, { other: 'x' }, { q: ' ' }, { q: 1 }, { q: 'x'.repeat(513) }])
    await assert.rejects(complete(agent), /Invalid REST argument/)
  assert.equal(count, 6)
})

test('unmentioned participation requires a reservation, skips silently, respects the cutoff and disables tools', async t => {
  const calls = []
  const base = await fixture(t, (_req, res, body) => {
    assert.equal(body.tools, undefined)
    calls.push(transcript(body.input))
    responses(res, { type: 'response.output_text.delta', delta: calls.length === 1 ? 'SKIP' : 'POST: Useful.' },
      { type: 'response.completed', response: { output: [] } })
  })
  const agent = { id: '1', base, webSearch: true, system: 'prompt', skills: new Map([['a', 'secret']]), historySince: 120,
    builtins: builtinNames, rest: [{ name: 'lookup', query: [] }], proactiveChannels: ['2'], proactiveIntervalMinutes: 10, channels: ['2'] }
  const s = new Session(null, '', agent, new Runner())
  s.ready({ id: '1', handle: 'atlas' }, '100')
  s.remember({ id: '2', kind: 'CHANNEL' })
  s.remember({ id: '3', kind: 'CHANNEL' })
  const msg = (seq, createdAt, text) => ({ senderId: '4', conversationId: '2', seq, createdAt, plain: { message: { content: { text } } } })
  const actions = []
  let latest
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const send = event => {
    latest = event
    const check = s.receive(event)
    t.mock.timers.tick(5000)
    return check
  }
  s.request = async op => {
    if (op.getHistory) return { events: { events: [msg('1', '110', 'private'), msg('2', '121', 'context'), latest] } }
    actions.push(op.agentAction)
    if (op.agentAction.triggerSeq === '5') throw new Error('not human', { cause: 'FORBIDDEN' })
    return { ok: {} }
  }
  await s.receive(msg('1', '110', 'private'))
  await s.receive({ ...msg('3', '130', 'different'), conversationId: '3' })
  const other = msg('4', '131', 'addressed to someone else')
  other.plain.message.content.mentions = [{ userId: '8' }]
  await s.receive(other)
  await send(msg('5', '132', 'bot'))
  await send(msg('6', '133', 'skip'))
  await send(msg('7', '134', 'too soon'))
  assert.deepEqual(calls, [['[#1 P1]\ncontext', '[#2 P1]\nskip']])
  assert.deepEqual(actions.map(a => a.triggerSeq), ['5', '6'])
  s.cooldowns.clear()
  await send(msg('8', '135', 'speak'))
  assert.deepEqual(actions.at(-1), { conversationId: '2', triggerSeq: '8', text: 'Useful.' })
  assert.ok(s.threads.has('2:8'))
  assert.equal(s.runner.running, 0)
})

test('a personal DM in the same socket read as Ready is handled once, only after valid auth', async t => {
  const agent = { id: '1', ownerId: '4', allowDms: true }
  const user = { id: '1', handle: 'mine', isBot: true, isAgent: true }
  const event = { conversationId: '2', seq: '2', senderId: '4', plain: { message: { content: { text: 'hello' } } } }
  const ws = { readyState: WebSocket.OPEN, send() {} }
  const s = new Session(ws, '', agent, new Runner())
  t.after(() => s.close())
  const auth = s.request({ auth: { agentId: agent.id } })
  const replies = []
  s.request = async ({ listConversations }) => listConversations
    ? { conversations: { conversations: [{ id: '2', kind: 'DM', memberIds: ['1', '4'] }] } }
    : { events: { events: [] } }
  s.reply = async (id, root, stream, messages, signal, delegated, seq) => { replies.push([id, seq]) }
  const push = { events: { events: [event] } }
  s.frame(push)
  assert.equal(s.seen.size, 0)
  s.frame({ reqId: '1', ready: { user, serverTime: '123' } })
  s.frame(push)
  s.frame(push)
  await auth
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(replies, [['2', '2']])
  assert.equal(s.connectedAt, 123)
  for (const change of [{ id: '5' }, { isBot: false }, { isAgent: false }]) {
    const bad = new Session(ws, '', agent, new Runner())
    const denied = bad.request({ auth: { agentId: agent.id } })
    bad.frame({ reqId: '1', ready: { user: { ...user, ...change } } })
    bad.frame(push)
    await assert.rejects(denied, { cause: 'UNAUTHENTICATED' })
    assert.equal(bad.runner.online.size, 0)
    assert.equal(bad.seen.size, 0)
  }
})

test('personal sessions refuse other users, tools and channels, and defer work while the runner is busy', async t => {
  const base = await fixture(t, (_req, res, body) => {
    assert.equal(body.tools, undefined)
    assert.deepEqual(body.messages.slice(1).map(m => m.content), ['prepare a note'])
    stream(res, { content: 'your note' })
  })
  const local = config({ RUNNER_MODE: 'paired', ORBITS_URL: env.ORBITS_URL, LLM_BASE_URL: base, ALLOW_HTTP: 'true' }).paired
  assert.equal(catalog(local).personalAgents, true)
  const rule = { dmUserId: '4', startAt: '60100', prompt: 'prepare a note', background: true }
  const load = override => assigned(local, {}, { ownerId: '4', user: { id: '1', isAgent: true, handle: 'mine' }, revision: '1',
    spec: { handle: 'mine', allowDms: true, model: 'test', builtins: {}, disabledTools: ['web_search'], schedules: [rule], ...override } })
  for (const change of [{ disabledTools: [] }, { builtins: { enabled: ['python'] } }, { modelKey: 'key' }, { allChannels: true },
    { peers: ['other'] }, { schedules: [{ ...rule, dmUserId: '5' }] }, { tools: ['lookup'] }]) assert.throws(() => load(change), /Invalid personal/)
  const agent = load({}), owner = { kind: 'DM', peer: '4' }, event = { senderId: '4', plain: { message: { content: { text: 'hi' } } } }
  assert.equal(target(agent, '1', owner, event), '0')
  assert.equal(target(agent, '1', owner, { ...event, senderId: '8' }), undefined)
  assert.equal(target(agent, '1', { ...owner, peer: '8' }, event), undefined)
  const runner = new Runner(), session = new Session(null, '', agent, runner), actions = []
  session.request = async op => { actions.push(op.agentAction); return { ok: {} } }
  session.ready({ id: '1', handle: 'mine' }, '100')
  t.after(() => session.close())
  runner.running = 2
  session.tick(60100)
  assert.equal(actions.length, 0)
  runner.running = 0
  session.tick(60101)
  for (let n = 0; n < 100 && runner.running; n++) await new Promise(resolve => setTimeout(resolve, 10))
  session.tick(60102)
  assert.deepEqual(actions, [{ scheduleNumber: 1, scheduledAt: '60100' }, { scheduleNumber: 1, scheduledAt: '60100', text: 'your note' }])
})

test('only the selected DM arms a follow-up, due slots run once and closing stops timers', async t => {
  const calls = []
  const base = await fixture(t, (_req, res, body) => {
    assert.equal(body.tools, undefined)
    calls.push(body.messages.slice(1).map(m => m.content))
    stream(res, { content: 'POST: checking in' })
  })
  const schedules = [{ dmUserId: '4', prompt: 'ask', afterSilenceMinutes: 1 }, { channelId: '3', startAt: '60100', prompt: 'post' },
    { channelId: '3', prompt: 'follow', afterSilenceMinutes: 1 }]
  const s = new Session(null, '', { id: '1', allowDms: true, schedules, skills: new Map(), system: '', base, builtins: builtinNames }, new Runner())
  const requests = []
  const last = { seq: '8', senderId: '1', createdAt: '100', plain: { message: { content: { text: 'previous' } } } }
  s.request = async op => {
    if (op.getHistory) return { events: { events: [last] } }
    requests.push(op.agentAction)
    return { ok: {} }
  }
  s.ready({ id: '1', handle: 'atlas' }, '100')
  t.after(() => s.close())
  s.remember({ id: '2', kind: 'DM' })
  s.armFollowUp({ conversationId: '2', ...last })
  assert.equal(s.followUps.size, 0)
  s.remember({ id: '2', kind: 'DM', memberIds: ['1', '5'] })
  s.armFollowUp({ conversationId: '2', ...last })
  assert.equal(s.followUps.size, 0)
  s.remember({ id: '2', kind: 'DM', memberIds: ['1', '4'] })
  s.armFollowUp({ conversationId: '2', ...last })
  s.frame({ events: { events: [{ conversationId: '2', seq: '9' }] } })
  assert.equal(s.followUps.size, 0)
  s.armFollowUp({ conversationId: '2', ...last })
  s.tick(60099)
  assert.equal(requests.length, 0)
  s.tick(60100)
  for (let n = 0; n < 100 && s.runner.running; n++) await new Promise(resolve => setTimeout(resolve, 10))
  s.tick(60200)
  assert.equal(s.runner.running, 0)
  assert.deepEqual(requests.slice(0, 2), [{ scheduleNumber: 1, conversationId: '2', triggerSeq: '8' }, { scheduleNumber: 2, scheduledAt: '60100' }])
  assert.deepEqual(requests.map(r => r.text).filter(Boolean), ['checking in', 'checking in'])
  assert.deepEqual(calls.sort(), [['post'], ['previous', 'ask']])
  s.close()
  assert.equal(s.me, undefined)
})

test('only the latest human question grants URLs; delegated replies never get built-ins', async t => {
  const seen = []
  const base = await fixture(t, (_req, res, body) => {
    seen.push(body.tools?.map(t => t.function))
    stream(res, { content: 'ok' })
  })
  const s = new Session(null, '', { base, id: '1', skills: new Map(), peers: [], builtins: builtinNames, searchUrl: 'https://search.example/search' }, new Runner())
  s.ready({ id: '1', handle: 'atlas' })
  s.fire = () => {}
  s.request = async () => ({ ok: {} })
  for (const delegated of [false, true]) {
    const input = ['https://old.test/', 'https://current.test/'].map(content => ({ role: 'user', content }))
    await s.reply('2', '0', '8', input, AbortSignal.timeout(3000), delegated, '1')
  }
  assert.deepEqual(seen[0].map(f => f.name), builtinNames)
  assert.deepEqual(seen[0].find(f => f.name === 'read_url').parameters.properties.url.enum, ['https://current.test/'])
  assert.equal(seen[1], undefined)
})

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

test('Responses recovers completed text or refusal once without exposing reasoning or duplicating deltas', async t => {
  let events
  const base = await fixture(t, (_req, res) => responses(res, ...events))
  const agent = { base, webSearch: true, skills: new Map() }
  const completed = (...output) => ({ type: 'response.completed', response: { output } })
  const message = (...content) => ({ type: 'message', role: 'assistant', content })
  const text = '검색 결과입니다.'
  const done = { type: 'response.output_text.done', text }
  const delta = { type: 'response.output_text.delta', delta: text }
  const result = completed({ type: 'reasoning', content: [{ text: 'private' }] }, { type: 'web_search_call' },
    message({ type: 'output_text', text, annotations: [{ type: 'url_citation', url: 'https://example.test/' }] }))
  for (events of [[result], [done, result], [delta, done, result], [{ ...delta, delta: '검색' }, result]])
    assert.equal(await complete(agent), text + '\nhttps://example.test/')
  events = [done, completed()]
  assert.equal(await complete(agent), text)
  events = [completed(message({ type: 'refusal', refusal: 'Not available.' }))]
  assert.equal(await complete(agent), 'Not available.')
  events = [completed(message({ type: 'output_text', text: '/browse {"query":"test"}' }))]
  assert.equal(await complete(agent), 'I could not verify this with a live web search.')
  events = [done]
  await assert.rejects(complete(agent), /Incomplete model stream/)
})

test('empty channel replies never become model history or arm follow-ups; human text is preserved', async t => {
  const inputs = []
  const base = await fixture(t, (_req, res, body) => {
    inputs.push(body.input.map(m => m.content))
    const text = [undefined, '(no answer)', '정상 답변'][inputs.length - 1]
    const output = text ? [{ type: 'message', content: [{ type: 'output_text', text }] }] : [{ type: 'web_search_call' }]
    responses(res, { type: 'response.completed', response: { output } })
  })
  const agent = { id: '1', base, webSearch: true, system: '', skills: new Map(), peers: [], replyInChannel: true,
    proactiveChannels: ['2'], schedules: [{ channelId: '2', afterSilenceMinutes: 1, prompt: 'follow up' }] }
  const s = new Session(null, '', agent, new Runner())
  s.ready({ id: '1', handle: 'atlas' }, '100')
  t.after(() => s.close())
  s.remember({ id: '2', kind: 'CHANNEL' })
  const history = []
  const message = (senderId, text) => ({ senderId, conversationId: '2', seq: String(history.length + 1), createdAt: '110',
    plain: { message: { content: { text, mentions: senderId === '1' ? [] : [{ userId: '1' }] } } } })
  history.push(message('1', '(no answer)'))
  history.push(message('3', '(no answer)'))
  s.fire = () => {}
  s.request = async op => {
    if (op.getHistory) return { events: { events: history.slice(0, -1) } }
    if (op.streamStart) return { ok: {} }
    const saved = message('1', op.streamEnd.final.plain.message.content.text)
    history.push(saved)
    return { sendResult: saved }
  }
  for (const question of ['첫 질문', '두 번째', '다시']) {
    history.push(message('3', question))
    await s.receive(history.at(-1))
    assert.notEqual(history.at(-1).plain.message.content.text, '(no answer)')
    assert.equal(s.followUps.size, question === '다시' ? 1 : 0)
  }
  assert.deepEqual(inputs.at(-1).slice(1), ['[#1 P1]\n(no answer)', '[#2 P1]\n첫 질문', '[#3 P1]\n두 번째', '[#4 P1]\n다시'])
  assert.equal(history.at(-1).plain.message.content.text, '정상 답변')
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
      if (req.method === 'GET') return res.writeHead(405).end() // No standalone MCP event stream.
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
