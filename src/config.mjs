// SPDX-License-Identifier: Apache-2.0
import { readFileSync, statSync } from 'node:fs'
import { builtinNames } from './builtins.mjs'

function check(ok, field) {
  if (!ok) throw new Error(`Invalid or missing ${field}`)
}

function read(path, field) {
  try {
    const stat = statSync(path)
    if (stat.isFile() && stat.size <= 256 * 1024) return readFileSync(path, 'utf8')
  } catch { /* Do not include paths or file contents in errors. */ }
  throw new Error(`Cannot read ${field} (regular file, max 256 KiB)`)
}

function keys(obj, allowed, field) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => allowed.includes(k)), field)
}

export function config(env) {
  function secret(name, required = true) {
    check(typeof name === 'string' && /^[A-Z][A-Z0-9_]*$/.test(name), 'secret variable name')
    const file = env[`${name}_FILE`]
    check(!(file && env[name]), `${name}: set either the value or its _FILE, not both`)
    const value = file ? read(file, name).trim() : env[name]?.trim()
    check((value || (!required && !file)) && !/[\r\n]/.test(value ?? ''), name)
    return value
  }
  function endpoint(value, field, allowHttp = env.ALLOW_HTTP === 'true') {
    check(URL.canParse(value), field)
    const url = new URL(value)
    check(!url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && allowHttp === true)), `${field} (HTTPS required unless HTTP is explicitly allowed)`)
    return url
  }
  const orbits = endpoint(env.ORBITS_URL, 'ORBITS_URL')
  check(orbits.pathname === '/', 'ORBITS_URL: use the server origin')
  const models = new Map()
  function addModel(url, key, webSearch = false, allowHttp) {
    const field = models.size ? 'LLM_ENDPOINTS_FILE URL' : 'LLM_BASE_URL'
    check(typeof url === 'string' && url.length <= 2048 && !/[?#]/.test(url), field)
    const base = endpoint(url, field, allowHttp).href.replace(/\/$/, '')
    check(!models.has(base), 'duplicate model endpoint')
    check(typeof webSearch === 'boolean' && (!webSearch || base === 'https://api.openai.com/v1'), 'webSearch requires the official OpenAI endpoint')
    models.set(base, { base, key, webSearch })
    return base
  }
  const base = addModel(env.LLM_BASE_URL, secret('LLM_API_KEY', false), env.OPENAI_WEB_SEARCH === 'true')
  if (env.LLM_ENDPOINTS_FILE) {
    let grants
    try { grants = JSON.parse(read(env.LLM_ENDPOINTS_FILE, 'LLM_ENDPOINTS_FILE')) }
    catch { throw new Error('Cannot read LLM_ENDPOINTS_FILE (regular JSON file, max 256 KiB)') }
    check(Array.isArray(grants) && grants.length <= 10, 'LLM_ENDPOINTS_FILE')
    for (const grant of grants) {
      keys(grant, ['url', 'tokenEnv', 'webSearch', 'allowHttp'], 'model endpoint fields')
      check(grant.allowHttp === undefined || typeof grant.allowHttp === 'boolean', 'allowHttp')
      addModel(grant.url, grant.tokenEnv === undefined ? undefined : secret(grant.tokenEnv), grant.webSearch, grant.allowHttp)
    }
  }
  function modelFor(url = '') {
    check(typeof url === 'string' && (!url || URL.canParse(url)), 'model URL')
    const model = models.get(url ? new URL(url).href.replace(/\/$/, '') : base)
    if (!model) throw new Error('Model endpoint not approved')
    return model
  }
  const historySince = env.HISTORY_SINCE ? Date.parse(env.HISTORY_SINCE) : undefined
  check(historySince === undefined || (historySince > 0 && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(env.HISTORY_SINCE)), 'HISTORY_SINCE (UTC timestamp)')
  if (env.RUNNER_MODE === 'paired') {
    check(!env.AGENTS_FILE && !env.ORBITS_TOKEN && !env.ORBITS_TOKEN_FILE, 'paired mode cannot use bot tokens or AGENTS_FILE')
    const mcp = env.MCP_URL && {
      url: endpoint(env.MCP_URL, 'MCP_URL'), token: secret('MCP_TOKEN', false),
      tools: new Set((env.MCP_TOOLS ?? '').split(',').map(name => name.trim()).filter(Boolean))
    }
    const searchUrl = env.SEARXNG_URL && endpoint(env.SEARXNG_URL, 'SEARXNG_URL', env.SEARXNG_ALLOW_HTTP === 'true').href
    check(!searchUrl || !/[?#]/.test(searchUrl), 'SEARXNG_URL')
    const managed = (env.MANAGED_BUILTINS || '').split(',').map(s => s.trim()).filter(Boolean)
    const valid = names => Array.isArray(names) && names.every(n => builtinNames.includes(n)) && new Set(names).size === names.length
    check(valid(managed) && builtinNames.length <= 32 && builtinNames.every(n => /^[\w-]{1,64}$/.test(n) && n !== 'load_skill'), 'MANAGED_BUILTINS or tool names')
    if (mcp) check(mcp.tools.size <= 32 && [...mcp.tools].every(n => /^[\w-]{1,64}$/.test(n) && n !== 'load_skill'), 'MCP_TOOLS')
    const builtins = new Map()
    if (env.BUILTIN_TOOLS_FILE) {
      let grants
      try { grants = JSON.parse(read(env.BUILTIN_TOOLS_FILE, 'BUILTIN_TOOLS_FILE')) }
      catch { throw new Error('Cannot read BUILTIN_TOOLS_FILE (regular JSON file, max 256 KiB)') }
      check(grants && typeof grants === 'object' && !Array.isArray(grants) && Object.keys(grants).length <= 10, 'BUILTIN_TOOLS_FILE (up to 10 agents)')
      for (const [id, names] of Object.entries(grants)) {
        check(/^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n && valid(names), 'built-in agent ID or tool names')
        builtins.set(id, names)
      }
    }
    const rest = new Map()
    if (env.REST_ENDPOINTS_FILE) {
      let grants
      try { grants = JSON.parse(read(env.REST_ENDPOINTS_FILE, 'REST_ENDPOINTS_FILE')) }
      catch { throw new Error('Cannot read REST_ENDPOINTS_FILE (regular JSON file, max 256 KiB)') }
      check(Array.isArray(grants) && grants.length <= 80, 'REST_ENDPOINTS_FILE')
      for (const grant of grants) {
        keys(grant, ['url', 'query', 'tokenEnv', 'apiKeyHeader'], 'REST endpoint fields')
        check(typeof grant.url === 'string' && grant.url.length <= 2048, 'REST URL')
        const url = endpoint(grant.url, 'REST endpoint').href
        const { query = [] } = grant
        check(!rest.has(url) && !/[?#]/.test(url) && Array.isArray(query) && query.length <= 8 && new Set(query).size === query.length &&
          query.every(q => typeof q === 'string' && /^[A-Za-z][\w.-]{0,63}$/.test(q)), 'REST URL or query names')
        check(grant.apiKeyHeader === undefined || typeof grant.apiKeyHeader === 'boolean', 'REST apiKeyHeader')
        rest.set(url, { query: new Set(query), apiKeyHeader: !!grant.apiKeyHeader, token: grant.tokenEnv === undefined ? undefined : secret(grant.tokenEnv) })
      }
    }
    const hostedOpenai = !!models.get('https://api.openai.com/v1')?.webSearch
    return { origin: orbits.origin, paired: { base, modelFor, historySince, mcp, rest, builtins, managed, searchUrl, hostedOpenai,
      code: secret('RUNNER_CODE', false), state: env.RUNNER_STATE_FILE || '/data/runner.json' } }
  }
  check(!env.RUNNER_MODE && !env.RUNNER_CODE && !env.RUNNER_CODE_FILE, 'RUNNER_MODE (use paired with a pairing code)')
  let entries = [{ tokenEnv: 'ORBITS_TOKEN' }]
  if (env.AGENTS_FILE) {
    try { entries = JSON.parse(read(env.AGENTS_FILE, 'AGENTS_FILE')) }
    catch { throw new Error('Cannot read AGENTS_FILE as JSON') }
  }
  check(Array.isArray(entries) && entries.length >= 1 && entries.length <= 10, 'agents (1–10)')
  const agents = entries.map(a => {
    keys(a, ['tokenEnv', 'model', 'modelUrl', 'systemPrompt', 'channels', 'allowDms', 'peers', 'skills', 'mcp'], 'agent fields')
    const model = a.model ?? env.LLM_MODEL
    check(typeof model === 'string' && model.trim(), 'LLM_MODEL or model')
    const system = a.systemPrompt ?? env.SYSTEM_PROMPT ?? 'Answer concisely in the language of the question.'
    check(typeof system === 'string', 'systemPrompt')
    check(a.allowDms === undefined || typeof a.allowDms === 'boolean', 'allowDms')
    check(a.channels === undefined || (Array.isArray(a.channels) && a.channels.every(id => typeof id === 'string' && /^[1-9]\d*$/.test(id))), 'channels')
    const peers = a.peers ?? []
    check(Array.isArray(peers) && peers.every(h => typeof h === 'string' && /^[\w.-]+$/.test(h)), 'peers (bot handles without @)')
    const skills = new Map()
    if (a.skills !== undefined) {
      check(a.skills && typeof a.skills === 'object' && !Array.isArray(a.skills) && Object.keys(a.skills).length <= 32, 'skills')
      for (const [name, file] of Object.entries(a.skills)) {
        check(/^[\w-]{1,64}$/.test(name) && typeof file === 'string', 'skill name or file')
        skills.set(name, read(file, 'skill'))
      }
    }
    let mcp
    if (a.mcp !== undefined) {
      keys(a.mcp, ['url', 'tokenEnv', 'tools'], 'mcp fields')
      const { url, tokenEnv, tools } = a.mcp
      check(Array.isArray(tools) && tools.length > 0 && tools.length <= 32 && tools.every(t =>
        typeof t === 'string' && /^[\w-]{1,64}$/.test(t) && t !== 'load_skill'), 'mcp.tools')
      mcp = { url: endpoint(url, 'mcp.url'), token: tokenEnv === undefined ? undefined : secret(tokenEnv), tools: new Set(tools) }
    }
    return { token: secret(a.tokenEnv), ...modelFor(a.modelUrl), historySince, model, system, channels: a.channels, allowDms: a.allowDms ?? true, peers, skills, mcp }
  })
  check(new Set(agents.map(a => a.token)).size === agents.length, 'duplicate bot token')
  return { origin: orbits.origin, agents }
}
