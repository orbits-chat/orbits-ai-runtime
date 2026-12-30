// SPDX-License-Identifier: Apache-2.0
import { config } from './config.mjs'
import { Session, Runner } from './orbits.mjs'

function connect(origin, agent, runner, index, delay = 1000) {
  const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/v1/ws', 'orbits.v1.json')
  const session = new Session(ws, origin, agent, runner)
  const label = `Agent ${index + 1}`
  let invalid = false
  const handshake = setTimeout(() => ws.close(), 20_000)
  let ping
  ws.onopen = async () => {
    try {
      const { ready } = await session.request({ auth: { token: agent.token, protocolVersion: 1 } })
      if (!ready.user?.isBot) {
        invalid = true
        ws.close()
        return
      }
      clearTimeout(handshake)
      session.ready(ready.user)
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
    clearTimeout(handshake)
    clearInterval(ping)
    session.close()
    if (code === 1008 || invalid) {
      console.error(`${label}: invalid or revoked bot credential; replace it and restart`)
      process.exitCode = 1
      return
    }
    console.warn(`${label}: disconnected, reconnecting`)
    setTimeout(() => connect(origin, agent, runner, index, Math.min(30_000, delay * 2)), delay + Math.random() * 500)
  }
}

let settings
try { settings = config(process.env) } catch (error) {
  console.error(error.message)
  process.exit(1)
}
const runner = new Runner()
settings.agents.forEach((agent, index) => connect(settings.origin, agent, runner, index))
