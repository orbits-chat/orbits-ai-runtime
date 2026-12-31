// SPDX-License-Identifier: Apache-2.0
// Adapted from orbits-chat/orbits examples/llm-bridge (Apache-2.0); one outbound session per bot.
import { answer } from './model.mjs'

const randomId = () => crypto.getRandomValues(new BigUint64Array(1))[0].toString()
const threadOf = message => message.threadRootSeq ?? '0'
const emptyReply = 'The model returned no text. Please try again.'
const emptyReplyKo = '모델에서 답변을 받지 못했습니다. 다시 시도해 주세요.'
const missingAnswer = text => !text?.trim() || ['(no answer)', emptyReply, emptyReplyKo].includes(text.trim())

export class Runner {
  online = new Map()
  running = 0
  starts = []

  take(now = Date.now()) {
    this.starts = this.starts.filter(at => now - at < 60_000)
    if (this.running >= 3 || this.starts.length >= 30) return false
    this.starts.push(now)
    this.running++
    return true
  }
}

export function target(agent, me, conversation, event, participating) {
  const message = event.plain?.message
  if (!message?.content?.text || event.senderId === me || !conversation || conversation.e2ee || conversation.archived) return
  const root = threadOf(message)
  if (conversation.kind === 'DM') return agent.allowDms ? root : undefined
  if (!['GROUP', 'CHANNEL'].includes(conversation.kind) || (agent.channels && !agent.channels.includes(conversation.id))) return
  const mentions = message.content.mentions ?? []
  if (!mentions.some(m => m.userId === me) && !(participating && !mentions.length)) return
  return root === '0' && !agent.replyInChannel ? event.seq : root
}

export function dueAt(rule, now) {
  if (rule.paused || rule.afterSilenceMinutes) return
  const start = Number(rule.startAt), every = (rule.repeatMinutes ?? 0) * 60_000
  if (!Number.isSafeInteger(start) || start <= 0 || start > now || (every && (every < 900_000 || every > 604_800_000))) return
  const due = every ? now - (now - start) % every : start
  if (now - due < 120_000) return due
}

// Only explicitly selected channels can contribute unaddressed history. Never backfill a channel on reconnect.
async function context(session, event) {
  const { conversationId, seq } = event
  const rootSeq = threadOf(event.plain.message)
  let history = []
  if (rootSeq !== '0') {
    const { events } = await session.request({ getThread: { conversationId, rootSeq, limit: 64 } })
    if (!events.hasMore) history = (events.events ?? []).filter(e => BigInt(e.seq) < BigInt(seq))
  } else {
    const dm = session.conversations.get(conversationId)?.kind === 'DM'
    const observe = session.agent.proactiveChannels?.includes(conversationId)
    if (dm || observe || session.agent.replyInChannel) {
      const { events } = await session.request({ getHistory: { conversationId, beforeSeq: seq, limit: 12 } })
      history = (events.events ?? []).filter(e => {
        if (!dm && !(Number(e.createdAt) >= session.connectedAt)) return false
        const m = e.plain?.message
        if (!m) return true
        return threadOf(m) === '0' && (dm || observe || e.senderId === session.me || m.content?.mentions?.some(v => v.userId === session.me))
      })
    }
  }
  const messages = []
  const edits = new Map()
  let bytes = 0
  for (const e of [...history, event].reverse()) {
    if (session.agent.historySince && !(Number(e.createdAt) >= session.agent.historySince)) continue
    const change = e.plain?.edit ?? e.plain?.delete
    if (change && !edits.has(change.targetSeq)) edits.set(change.targetSeq, change.content?.text ?? '')
    const text = edits.get(e.seq) ?? e.plain?.message?.content?.text
    if (!text || (e.senderId === session.me && missingAnswer(text))) continue
    bytes += Buffer.byteLength(text)
    if (bytes > 32_768 || messages.length >= 12) break
    messages.unshift({ role: e.senderId === session.me ? 'assistant' : 'user', content: text })
  }
  return [{ role: 'system', content: session.agent.system }, ...messages]
}

export class Session {
  id = 0
  pending = new Map()
  conversations = new Map()
  active = new Map()
  threads = new Set()
  seen = new Set()

  handoffs = new Set()
  cooldowns = new Map()
  attempted = new Map()
  followUps = new Map()

  constructor(ws, origin, agent, runner) {
    Object.assign(this, { ws, origin, agent, runner })
  }

  ready(user, serverTime = Date.now()) {
    this.me = user.id
    this.handle = user.handle
    this.runner.online.set(this.handle, this)
    this.connectedAt = Number(serverTime)
    this.skew = this.connectedAt - Date.now()
    if (this.agent.id && this.agent.schedules?.some(s => !s.paused)) {
      this.timer = setInterval(() => this.tick(), 10_000)
      this.tick()
    }
  }

  tick(now = Date.now() + this.skew) {
    this.agent.schedules.forEach((rule, index) => {
      if (rule.paused || !this.me) return
      const follow = this.followUps.get(index)
      const at = follow?.due ?? dueAt(rule, now)
      if (at == null || at > now || now - at >= 120_000 || this.attempted.get(index) === at) return
      if (rule.dmUserId ? !this.agent.allowDms : !rule.channelId || (this.agent.channels && !this.agent.channels.includes(rule.channelId))) return
      const dm = rule.dmUserId && [...this.conversations.values()].find(c => c.peer === rule.dmUserId)
      const id = follow?.conversationId ?? rule.channelId ?? dm?.id ?? `dm:${rule.dmUserId}`
      const conversation = this.conversations.get(id)
      if (conversation?.archived || conversation?.e2ee || this.active.has(id) || !this.runner.take()) return
      this.attempted.set(index, at)
      const trigger = follow ? { conversationId: id, triggerSeq: follow.seq } : { scheduledAt: String(at) }
      this.automate(id, { scheduleNumber: index + 1, ...trigger }, rule).catch(() => console.error('Scheduled action failed'))
    })
  }

  armFollowUp({ conversationId, seq, createdAt }) {
    const conversation = this.conversations.get(conversationId)
    this.agent.schedules?.forEach((rule, index) => {
      if (rule.paused || !rule.afterSilenceMinutes) return
      const matches = rule.channelId ? rule.channelId === conversationId :
        rule.dmUserId && conversation?.kind === 'DM' && rule.dmUserId === conversation.peer
      if (!matches) return
      this.followUps.set(index, { conversationId, seq, due: Number(createdAt) + rule.afterSilenceMinutes * 60_000 })
    })
  }

  // Reserve before calling the model. No typing, partial output, handoffs or error messages for unsolicited turns.
  async automate(id, action, rule, event) {
    const abort = new AbortController()
    this.active.set(id, { abort })
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(115_000)])
    try {
      const { ok } = await this.request({ agentAction: action })
      if (!ok || signal.aborted) return
      let messages
      if (event) {
        this.cooldowns.set(id, Date.now() + this.agent.proactiveIntervalMinutes * 60_000)
        messages = await context(this, event)
        messages[0].content += '\nYou were not addressed. Only contribute if the latest message needs your help and you can add something specific. Otherwise stay silent.'
      } else {
        messages = [{ role: 'system', content: this.agent.system }]
        if (rule.afterSilenceMinutes) {
          const { events } = await this.request({ getHistory: { conversationId: id, limit: 1 } })
          const last = events.events?.[0]
          if (last?.seq !== action.triggerSeq || last.senderId !== this.me || missingAnswer(last.plain?.message?.content?.text) ||
              (this.agent.historySince && !(Number(last.createdAt) >= this.agent.historySince))) return
          messages.push({ role: 'assistant', content: last.plain.message.content.text })
        }
        messages.push({ role: 'user', content: rule.prompt })
      }
      messages[0].content += '\nOutput only POST: followed by the finished message in the conversation language, or SKIP to stay silent if not useful or conditions are unmet. Never print a tool call.'
      const agent = { ...this.agent, builtins: [] }
      if (event || rule?.afterSilenceMinutes) Object.assign(agent, { noTools: true, mcp: undefined, rest: [], skills: new Map() })
      signal.throwIfAborted()
      let output = ''
      for await (const chunk of answer(agent, messages, signal, () => {})) {
        output += chunk
        if (Buffer.byteLength(output) > 16_384) return
      }
      const text = /^POST:\s*([\s\S]+)$/.exec(output.trim())?.[1].trim()
      if (missingAnswer(text) || /^(?:SKIP$|\/(?:browse|web_search)\s*\{)/i.test(text) || signal.aborted) return
      await this.request({ agentAction: { ...action, text } })
      if (event && !this.agent.replyInChannel) this.trackThread(id, event.seq)
    } catch (error) {
      if (!signal.aborted && !['RATE_LIMITED', 'FORBIDDEN', 'NOT_FOUND'].includes(error.cause)) throw error
    } finally {
      this.active.delete(id)
      this.runner.running--
    }
  }

  trackThread(id, root) {
    this.threads.add(`${id}:${root}`)
    if (this.threads.size > 256) this.threads.delete(this.threads.values().next().value)
  }

  // Only the sender can arm a single-use handoff. A handle in arbitrary bot output is never sufficient.
  handoff(content, conversationId, streamId) {
    if (this.conversations.get(conversationId)?.kind === 'DM') return
    const handle = /^@([\w.-]+)(?=\s|$)/.exec(content.text)?.[1]
    const peer = this.runner.online.get(handle)
    if (!peer || peer === this || !this.agent.peers.includes(handle) || !peer.agent.peers.includes(this.handle)) return
    if (peer.agent.channels && !peer.agent.channels.includes(conversationId)) return
    content.mentions = [{ userId: peer.me, offset: 0, length: Buffer.byteLength(`@${handle}`) }]
    peer.handoffs.add(`${conversationId}:${this.me}:${streamId}`)
    if (peer.handoffs.size > 32) peer.handoffs.delete(peer.handoffs.values().next().value)
  }

  request(op) {
    return new Promise((resolve, reject) => {
      const reqId = String(++this.id)
      if (this.ws.readyState !== WebSocket.OPEN) throw new Error('Disconnected')
      this.ws.send(JSON.stringify({ reqId, ...op }))
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new Error('Orbits timeout'))
        this.ws.close()
      }, 15_000)
      this.pending.set(reqId, frame => {
        clearTimeout(timer)
        if (!frame || frame.error) reject(new Error('Orbits request failed', { cause: frame?.error?.code }))
        else resolve(frame)
      })
    })
  }

  fire(op) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(op))
  }

  close() {
    clearInterval(this.timer)
    for (const resolve of this.pending.values()) resolve(null)
    this.pending.clear()
    for (const job of this.active.values()) job.abort.abort('disconnected')
    if (this.runner.online.get(this.handle) === this) this.runner.online.delete(this.handle)
    this.me = undefined
  }

  remember({ id, workspaceId, kind, archived, e2ee, memberIds }) {
    const peer = kind === 'DM' ? memberIds?.find(uid => uid !== this.me) : undefined
    this.conversations.set(id, { id, workspaceId, kind, archived, e2ee, peer })
    if (archived || e2ee) this.active.get(id)?.abort.abort('removed')
  }

  frame(f) {
    if (f.reqId && f.reqId !== '0') {
      this.pending.get(f.reqId)?.(f)
      this.pending.delete(f.reqId)
      return
    }
    if (!this.me) return
    if (f.conversationUpdated) this.remember(f.conversationUpdated.conversation)
    if (f.conversationRemoved) {
      const id = f.conversationRemoved.conversationId
      this.conversations.delete(id)
      this.active.get(id)?.abort.abort('removed')
      for (const key of this.threads) if (key.startsWith(`${id}:`)) this.threads.delete(key)
    }
    if (f.streamCancel) {
      const job = this.active.get(f.streamCancel.conversationId)
      if (job?.streamId === f.streamCancel.streamId) job.abort.abort('stop')
    }
    for (const event of f.events?.events ?? []) {
      for (const [index, follow] of this.followUps) {
        if (follow.conversationId === event.conversationId && BigInt(event.seq) > BigInt(follow.seq)) this.followUps.delete(index)
      }
      this.receive(event).catch(() => console.error('Orbits event failed; check connection and membership'))
    }
  }

  async receive(event) {
    const { conversationId: id, senderId, seq } = event
    const message = event.plain?.message
    if (!message?.content?.text || senderId === this.me || this.seen.has(`${id}:${seq}`)) return
    if (this.agent.historySince && !(Number(event.createdAt) >= this.agent.historySince)) return
    const delegated = this.handoffs.delete(`${id}:${senderId}:${message.streamId}`)
    if (message.streamId && !(delegated && message.content.mentions?.some(m => m.userId === this.me))) return
    this.seen.add(`${id}:${seq}`)
    if (this.seen.size > 512) this.seen.delete(this.seen.values().next().value)
    if (!this.conversations.has(id)) {
      // A live push can precede ConversationUpdated. Only the latest page is needed for a newly active chat.
      this.refresh ??= this.request({ listConversations: { limit: 100 } }).then(({ conversations }) => {
        for (const c of conversations.conversations ?? []) if (!this.conversations.has(c.id)) this.remember(c)
      }).finally(() => { this.refresh = undefined })
      await this.refresh
    }
    const conversation = this.conversations.get(id)
    const root = target(this.agent, this.me, conversation, event, this.threads.has(`${id}:${threadOf(message)}`))
    if (!this.me) return
    if (!root) {
      if (!this.agent.id || conversation?.kind !== 'CHANNEL' || conversation.e2ee || conversation.archived || threadOf(message) !== '0' ||
          message.content.mentions?.length || !this.agent.proactiveChannels?.includes(id) || !(this.agent.proactiveIntervalMinutes > 0) ||
          (this.agent.channels && !this.agent.channels.includes(id)) || this.cooldowns.get(id) > Date.now() || this.active.has(id) || !this.runner.take()) return
      return this.automate(id, { conversationId: id, triggerSeq: seq }, null, event)
    }
    const main = root === '0' && conversation.kind !== 'DM'
    if (main && this.cooldowns.get(`mention:${id}`) > Date.now()) return
    if (this.active.has(id) || !this.runner.take()) {
      console.warn('Busy or rate limited; skipped event')
      return
    }
    const job = { streamId: randomId(), abort: new AbortController() }
    this.active.set(id, job)
    const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(120_000)])
    try {
      // A paired runner has no general REST privileges. Core verifies its trigger before accepting StreamStart.
      if (!this.agent.id) {
        const member = await fetch(`${this.origin}/v1/workspaces/${conversation.workspaceId}/members/${senderId}`, {
          headers: { authorization: `Bearer ${this.agent.token}`, accept: 'application/json' }, redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
        })
        if (!member.ok) throw new Error('Cannot verify sender')
        const { user } = await member.json()
        if (user?.id !== senderId || Boolean(user.isBot) !== delegated) return
      }
      const messages = await context(this, event)
      signal.throwIfAborted()
      const saved = await this.reply(id, root, job.streamId, messages, signal, delegated, seq)
      if (root !== '0' && !signal.aborted) this.trackThread(id, root)
      if (saved && !signal.aborted && !delegated) this.armFollowUp(saved)
    } finally {
      this.runner.running--
      this.active.delete(id)
    }
  }

  async reply(conversationId, threadRootSeq, streamId, messages, signal, delegated, seq) {
    const typing = kind => this.fire({ typing: { conversationId, threadRootSeq, kind } })
    await this.request({ streamStart: { conversationId, threadRootSeq, streamId, triggerSeq: this.agent.id ? seq : undefined } })
    if (threadRootSeq === '0' && this.agent.replyIntervalSeconds && this.conversations.get(conversationId)?.kind !== 'DM')
      this.cooldowns.set(`mention:${conversationId}`, Date.now() + this.agent.replyIntervalSeconds * 1000)
    typing('THINKING')
    let text = '', sent = 0, failed = false
    const ticker = setInterval(() => {
      if (sent === text.length || signal.aborted || (!sent && '(no answer)'.startsWith(text.trim()))) return
      // At most 2048 UTF-16 units fit comfortably in the 8 KiB delta limit. Keep surrogate pairs together.
      let end = Math.min(sent + 2048, text.length)
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--
      if (end > sent) this.fire({ streamDelta: { conversationId, streamId, text: text.slice(sent, end) } })
      sent = end
    }, 250)
    try {
      signal.throwIfAborted()
      let bytes = 0
      const agent = delegated ? { ...this.agent, mcp: undefined, rest: [], builtins: [], webSearch: false } : this.agent
      for await (const chunk of answer(agent, messages, signal, () => typing('TOOL_USE'))) {
        bytes += Buffer.byteLength(chunk)
        if (bytes > 16_000) {
          const prefix = Buffer.from(chunk).subarray(0, 16_000 - Buffer.byteLength(text))
          text += new TextDecoder().decode(prefix, { stream: true }) + ' …'
          break
        }
        text += chunk
      }
    } catch (error) {
      failed = true
      if (signal.reason === 'stop') text = text.trim() || '(stopped)'
      else if (signal.reason === 'removed' || !this.me) return
      else {
        // Upstream errors may echo keys, prompts or private tool output.
        console.error(/^Model HTTP \d{3}$/.test(error.message) ? error.message : 'Model or tool request failed')
        text = signal.aborted ? 'Request timed out.' : 'Model or tool request failed.'
      }
    } finally {
      clearInterval(ticker)
      typing('STOPPED')
    }
    if (missingAnswer(text)) {
      failed = true
      console.warn(text.trim() ? 'Model returned a placeholder' : 'Model returned no visible text')
      text = /[가-힣]/.test(messages.findLast(m => m.role === 'user')?.content) ? emptyReplyKo : emptyReply
    }
    const content = { text: text.trim() }
    if (!failed && !delegated && !signal.aborted) this.handoff(content, conversationId, streamId)
    const final = { conversationId, clientMsgId: randomId(), plain: { message: { threadRootSeq, content } } }
    try {
      const { sendResult } = await this.request({ streamEnd: { streamId, final } })
      if (!failed && !content.mentions) return sendResult
    } catch (error) {
      // A permitted peer may not have joined this channel. Keep the answer without delegating.
      if (!this.agent.id || !content.mentions || error.cause !== 'FORBIDDEN') throw error
      delete content.mentions
      await this.request({ streamEnd: { streamId, final } })
    }
  }
}
