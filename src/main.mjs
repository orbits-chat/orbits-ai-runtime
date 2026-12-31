// SPDX-License-Identifier: Apache-2.0
import { config } from './config.mjs'
import { Session, Runner } from './orbits.mjs'
import { follow } from './paired.mjs'

const runner = new Runner()
let settings
try { settings = config(process.env) } catch (error) {
  console.error(error.message)
  process.exit(1)
}

function connect(agent, label, signal, revoked, delay = 1000) {
  if (signal?.aborted) return
  const { origin } = settings
  const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/v1/ws', 'orbits.v1.json')
  const session = new Session(ws, origin, agent, runner)
  const stop = () => { session.close(); ws.close() }
  signal?.addEventListener('abort', stop, { once: true })
  let invalid = false
  const handshake = setTimeout(() => ws.close(), 20_000)
  let ping
  ws.onopen = async () => {
    try {
      const { ready } = await session.request({ auth: { token: agent.token, protocolVersion: 1, agentId: agent.id, agentRevision: agent.revision } })
      if (!ready.user?.isBot || (agent.id && (!ready.user.isAgent || ready.user.id !== agent.id))) {
        invalid = true
        ws.close()
        return
      }
      clearTimeout(handshake)
      session.ready(ready.user, ready.serverTime)
      delay = 1000
      ping = setInterval(() => session.request({ ping: {} }).catch(() => ws.close()), 30_000)
      console.log(`${label}: connected as @${ready.user.handle}`)
    } catch (error) {
      invalid = error.cause === 'UNAUTHENTICATED'
      ws.close()
    }
  }
  ws.onmessage = event => {
    try { session.frame(JSON.parse(event.data)) } catch { ws.close() }
  }
  ws.onerror = () => console.error(`${label}: WebSocket error`)
  ws.onclose = ({ code }) => {
    signal?.removeEventListener('abort', stop)
    clearTimeout(handshake)
    clearInterval(ping)
    session.close()
    if (signal?.aborted) return
    if (code === 1008 || invalid) {
      if (revoked) return revoked()
      console.error(`${label}: invalid or revoked bot credential; replace it and restart`)
      process.exitCode = 1
      return
    }
    console.warn(`${label}: disconnected, reconnecting`)
    setTimeout(() => connect(agent, label, signal, revoked, Math.min(30_000, delay * 2)), delay + Math.random() * 500)
  }
}

if (settings.paired) {
  follow(settings.origin, settings.paired, (agent, signal, revoked) => connect(agent, `Agent ${agent.id}`, signal, revoked))
    .catch(() => { console.error('Runner authorization failed. Check pairing code, server and state volume.'); process.exitCode = 1 })
} else settings.agents.forEach((agent, index) => connect(agent, `Agent ${index + 1}`))
