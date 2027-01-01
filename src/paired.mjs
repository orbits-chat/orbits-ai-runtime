// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync, privateDecrypt } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { builtinNames } from './builtins.mjs'
import { setTimeout as sleep } from 'node:timers/promises'

async function post(origin, path, body, token) {
  const response = await fetch(`${origin}/v1/agent-runners/${path}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body)
  })
  if (!response.ok) throw new Error(`Runner ${path} failed`, { cause: response.status })
  return response.json()
}

async function credentials(origin, { state, code }) {
  if (existsSync(state)) {
    const saved = JSON.parse(readFileSync(state, 'utf8'))
    if (saved.origin !== origin || !saved.token || !saved.privateKey) throw new Error('Wrong runner state')
    return saved
  }
  if (!code) throw new Error('Pairing requires a code')
  const keys = generateKeyPairSync('rsa', { modulusLength: 3072 })
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const { token } = await post(origin, 'pair', { code, publicKey })
  if (!token) throw new Error('Missing credential')
  const saved = { origin, token, privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) }
  writeFileSync(state, JSON.stringify(saved), { mode: 0o600, flag: 'wx' })
  console.log('Paired. Keep the state volume; remove the one-time code from the environment.')
  return saved
}

// Report only names and policy. A socket or configured service is not a guarantee of a successful call.
export function catalog(local) {
  const sandbox = statSync('/exchange/tools.sock', { throwIfNoEntry: false })?.isSocket()
  const ready = builtinNames.filter(name => name === 'web_search' ? !!local.searchUrl : name === 'read_url' || sandbox)
  const grants = Object.fromEntries([...local.builtins].map(([id, enabled]) => [id, { enabled }]))
  return { personalAgents: true, installed: builtinNames, ready, managed: local.managed, grants, mcp: [...(local.mcp?.tools ?? [])],
    restEndpoints: local.rest.size, hostedDefault: local.modelFor().webSearch, hostedOpenai: local.hostedOpenai }
}

// Only local settings determine where requests and secrets can go. Never treat a remote skill as a path.
export function assigned(local, { token, privateKey }, { user, revision, spec, ownerId }) {
  function open(kind, url, sealed, fallback) {
    if (!sealed) return fallback
    if (!url) throw new Error('Missing bound endpoint')
    return privateDecrypt({ key: privateKey, oaepHash: 'sha256', oaepLabel: Buffer.from(`orbits-agent-v1:${kind}:${spec.handle}:${url}`) },
      Buffer.from(sealed, 'base64')).toString('utf8')
  }
  if (!user.isAgent || !user.id || !revision || !spec.model || spec.handle !== user.handle || spec.paused) throw new Error('Invalid assignment')
  if (ownerId && (!/^[1-9]\d*$/.test(ownerId) || ownerId === user.id || !spec.allowDms || spec.allChannels || spec.channelIds?.length ||
      spec.proactiveChannelIds?.length || spec.peers?.length || spec.modelKey || spec.mcpUrl || spec.tools?.length || spec.restTools?.length ||
      Object.keys(spec.skills ?? {}).length || !spec.builtins || spec.builtins.enabled?.length || !spec.disabledTools?.includes('web_search') ||
      spec.schedules?.some(s => s.dmUserId !== ownerId || s.channelId || s.afterSilenceMinutes))) throw new Error('Invalid personal agent')
  const provider = local.modelFor(spec.modelUrl)
  if (spec.disabledTools !== undefined && !Array.isArray(spec.disabledTools)) throw new Error('Invalid tool restrictions')
  const disabled = new Set(spec.disabledTools)
  const mcpTools = (spec.tools ?? []).filter(name => !disabled.has(name))
  let mcp
  if (spec.mcpUrl && !spec.tools?.length) throw new Error('MCP tools required')
  if (mcpTools.length) {
    if (!local.mcp || !spec.mcpUrl || new URL(spec.mcpUrl).href !== local.mcp.url.href ||
        !mcpTools.every(name => local.mcp.tools.has(name))) throw new Error('MCP endpoint or tool not approved')
    mcp = { url: local.mcp.url, tools: new Set(mcpTools), token: open('mcp', spec.mcpUrl, spec.mcpKey, local.mcp.token) }
  }
  const grants = local.builtins.get(user.id) ?? []
  const enabled = spec.builtins === undefined ? grants : (spec.builtins?.enabled ?? [])
  if (!Array.isArray(enabled)) throw new Error('Invalid built-in tools')
  const builtins = [...new Set([...grants, ...local.managed])].filter(name => enabled.includes(name) &&
    (name !== 'web_search' || (local.searchUrl && !provider.webSearch)))
  const names = new Set(['load_skill', ...mcpTools])
  if (provider.webSearch && names.has('web_search')) throw new Error('Duplicate tool name')
  for (const name of builtins) {
    if (names.has(name)) throw new Error('Duplicate tool name')
    names.add(name)
  }
  names.add('web_search')
  if ((spec.restTools?.length ?? 0) > 8) throw new Error('Too many REST tools')
  const rest = (spec.restTools ?? []).filter(tool => !disabled.has(tool.name)).map(({ name, description, url, query = [], apiKeyHeader = false, key }) => {
    const endpoint = new URL(url).href
    const approved = local.rest.get(endpoint)
    if (!approved || typeof name !== 'string' || !/^[\w-]{1,64}$/.test(name) || names.has(name) ||
        typeof description !== 'string' || !description.trim() || description.length > 512 ||
        !Array.isArray(query) || query.length !== approved.query.size || new Set(query).size !== query.length ||
        !query.every(q => approved.query.has(q)) || typeof apiKeyHeader !== 'boolean' ||
        (!key && approved.token && apiKeyHeader !== approved.apiKeyHeader)) throw new Error('REST tool not approved')
    names.add(name)
    const purpose = `rest:${name}:${apiKeyHeader ? 'key' : 'bearer'}`
    const credential = open(purpose, url, key, approved.token)
    if (credential && /[\r\n]/.test(credential)) throw new Error('Invalid REST credential')
    return { name, description, url: endpoint, query, apiKeyHeader, token: credential }
  })
  return { id: user.id, ownerId, revision, token, model: spec.model, system: spec.systemPrompt ?? '', rest, builtins,
    ...provider, key: open('model', spec.modelUrl, spec.modelKey, provider.key), historySince: local.historySince, mcp,
    searchUrl: local.searchUrl, disableHostedSearch: disabled.has('web_search'),
    skills: new Map(disabled.has('load_skill') ? [] : Object.entries(spec.skills ?? {})), peers: spec.peers ?? [],
    replyInChannel: Boolean(spec.replyInChannel), replyIntervalSeconds: spec.replyIntervalSeconds ?? 0,
    proactiveChannels: spec.proactiveChannelIds ?? [], proactiveIntervalMinutes: spec.proactiveIntervalMinutes ?? 0,
    schedules: spec.schedules ?? [],
    channels: spec.allChannels ? undefined : (spec.channelIds ?? []), allowDms: Boolean(spec.allowDms) }
}

export async function follow(origin, local, start) {
  const saved = await credentials(origin, local)
  const active = new Map()
  let revision = '0', lastSync = Date.now()
  const stopAll = () => {
    for (const entry of active.values()) entry.stop.abort()
    active.clear()
    revision = '0'
  }
  while (true) {
    try {
      const roster = await post(origin, 'sync', { revision, catalog: catalog(local) }, saved.token)
      lastSync = Date.now()
      if (roster.disabled) stopAll()
      else if (!roster.unchanged) {
        const wanted = new Map((roster.agents ?? []).map(a => [a.user.id, a]))
        for (const [id, current] of active) {
          if (wanted.get(id)?.revision === current.revision) continue
          current.stop.abort()
          active.delete(id)
        }
        revision = roster.revision
        for (const [id, item] of wanted) {
          if (active.has(id)) continue
          try {
            const agent = assigned(local, saved, item)
            const stop = new AbortController()
            active.set(id, { revision: item.revision, stop })
            start(agent, stop.signal, () => {
              if (active.get(id)?.stop !== stop) return
              active.delete(id)
              revision = '0'
            })
          } catch {
            console.error(`Agent ${id}: check endpoint permissions, tool allowlist and sealed credentials`)
          }
        }
      }
    } catch (error) {
      if (error.cause === 401 || error.cause === 403) { stopAll(); throw error }
      if (Date.now() - lastSync > 60_000) stopAll()
      console.warn('Runner sync unavailable; retrying')
    }
    await sleep(15_000)
  }
}
