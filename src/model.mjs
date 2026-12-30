// SPDX-License-Identifier: Apache-2.0
import { EventSourceParserStream } from 'eventsource-parser/stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const bearer = token => token ? { authorization: `Bearer ${token}` } : {}
const maxCalls = 3

// Tool definitions and dispatch use the very same per-request allowlist. Never use model input as a path or URL.
async function toolsFor({ skills, mcp }, signal, client, transport) {
  const tools = new Map()
  if (skills.size) tools.set('load_skill', {
    description: 'Read one of your assigned Markdown instructions.',
    parameters: { type: 'object', properties: { name: { type: 'string', enum: [...skills.keys()] } }, required: ['name'], additionalProperties: false },
    run: ({ name }) => skills.get(name) ?? 'No such assigned skill.'
  })
  if (!mcp) return tools
  const options = { signal, timeout: 10_000 }
  await client.connect(transport, options)
  let cursor, pages = 0
  do {
    if (++pages > 8) throw new Error('MCP catalog too large')
    const page = await client.listTools({ cursor }, options)
    for (const tool of page.tools) {
      if (!mcp.tools.has(tool.name) || tool.annotations?.readOnlyHint !== true) continue
      tools.set(tool.name, {
        description: tool.description ?? tool.name, parameters: tool.inputSchema,
        async run(args) {
          const result = await client.callTool({ name: tool.name, arguments: args }, undefined, options)
          if (result.isError) return 'Tool failed.'
          return result.content.filter(c => c.type === 'text').map(c => c.text).join('\n').slice(0, 16_000)
        }
      })
    }
    cursor = page.nextCursor
  } while (cursor && !signal.aborted)
  return tools
}

async function* completion(agent, messages, tools, signal) {
  const response = await fetch(`${agent.base}/chat/completions`, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'content-type': 'application/json', ...bearer(agent.key) },
    body: JSON.stringify({ model: agent.model, messages, stream: true, ...(tools.length && { tools }) })
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Model HTTP ${response.status}`)
  }
  const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 256 * 1024 }))
  for await (const { data } of stream) {
    if (data === '[DONE]') return
    const event = JSON.parse(data)
    if (event.error) throw new Error('Model stream failed')
    const choice = event.choices?.[0]
    if (choice?.delta) yield choice.delta
    if (choice?.finish_reason) return
  }
  throw new Error('Incomplete model stream')
}

export async function* answer(agent, messages, signal, onTool) {
  const client = agent.mcp && new Client({ name: 'orbits-ai-runtime', version: '0.1.0' })
  const transport = agent.mcp && new StreamableHTTPClientTransport(agent.mcp.url, {
    requestInit: { headers: bearer(agent.mcp.token) },
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([signal, init.signal].filter(Boolean)) })
  })
  try {
    const available = await toolsFor(agent, signal, client, transport)
    const definitions = [...available].map(([name, { description, parameters }]) => ({ type: 'function', function: { name, description, parameters } }))
    let remaining = maxCalls
    while (true) {
      const calls = []
      let content = ''
      for await (const delta of completion(agent, messages, definitions, signal)) {
        if (delta.content) {
          content += delta.content
          yield delta.content
        }
        for (const part of delta.tool_calls ?? []) {
          if (!Number.isInteger(part.index) || part.index < 0 || part.index >= remaining) throw new Error('Tool limit')
          const call = calls[part.index] ??= { type: 'function', id: '', function: { name: '', arguments: '' } }
          call.id += part.id ?? ''
          call.function.name += part.function?.name ?? ''
          call.function.arguments += part.function?.arguments ?? ''
          if (call.id.length > 256 || call.function.name.length > 64 || call.function.arguments.length > 16_384) throw new Error('Tool input too large')
        }
      }
      if (!calls.length) return
      remaining -= calls.length
      messages.push({ role: 'assistant', content: content || null, tool_calls: calls })
      for (const call of calls) {
        signal.throwIfAborted()
        const tool = available.get(call.function.name)
        if (!call.id || !tool) throw new Error('Tool not allowed')
        onTool()
        const output = await tool.run(JSON.parse(call.function.arguments || '{}'))
        messages.push({ role: 'tool', tool_call_id: call.id, content: output })
      }
    }
  } finally {
    if (transport?.sessionId && !signal.aborted) await transport.terminateSession().catch(() => {})
    await client?.close()
  }
}
