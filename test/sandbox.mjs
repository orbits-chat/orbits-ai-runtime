// SPDX-License-Identifier: Apache-2.0
// Only run against the disposable networkless sandbox from test/sandbox.yml.
import test from 'node:test'
import assert from 'node:assert/strict'
import { addBuiltins, builtinNames } from '../src/builtins.mjs'
import { answer } from '../src/model.mjs'

const run = (name, args) => {
  const tools = new Map()
  addBuiltins(tools, builtinNames, '', AbortSignal.timeout(15_000))
  return tools.get(name).run(args)
}

test('decimal arithmetic, timezone offsets, calendar days and compatible units', async () => {
  assert.equal(JSON.parse(await run('calculator', { expression: '100*(1+5/100)**2 + 0.1 + 0.2' })), '110.5500')
  for (const expression of ['2/0', 'print(1)', 'n+1', '2**10001']) assert.match(await run('calculator', { expression }), /^Tool failed/)
  const at = '2024-02-28T17:00:00Z'
  assert.deepEqual(JSON.parse(await run('datetime', { at, timezone: 'Asia/Seoul', days: 1 })),
    { iso: '2024-03-01T02:00:00+09:00', timezone: 'Asia/Seoul', weekday: 'Friday' })
  assert.ok(Math.abs(Date.parse(JSON.parse(await run('datetime', {})).iso) - Date.now()) < 5000)
  assert.match(await run('datetime', { timezone: '../invalid' }), /^Tool failed/)
  for (const [source, target, value, expected] of [['F', 'C', 32, 0], ['mi', 'km', 1, 1.609344], ['t', 'kg', 1, 1000]])
    assert.equal(Number(await run('unit_convert', { source, target, value })), expected)
  assert.match(await run('unit_convert', { source: 'm', target: 'kg', value: 1 }), /^Tool failed/)
})

test('CSV and JSON analysis handle quoted headers and missing values; never guess a numeric column', async () => {
  const data = '"team,name",hours\n"A,B",1\nC,\nD,3'
  assert.deepEqual(JSON.parse(await run('data_analysis', { data })), { rows: 3, columns: ['team,name', 'hours'] })
  const expected = { count: 2, missing: 1, min: '1', max: '3', sum: '4', mean: '2', median: '2', population_stddev: '1' }
  for (const args of [{ data, column: 'hours' }, { data: '[1,null,3]' }, { data: '[{"v":3},{"v":1},{"v":null}]', column: 'v' }])
    assert.deepEqual(JSON.parse(await run('data_analysis', args)), expected)
  assert.match(await run('data_analysis', { data, column: 'absent' }), /^Tool failed/)
})

test('Python: supported math and text charts, fresh process, no paths, system imports or oversized results', async () => {
  const evaluate = code => run('python', { code })
  const result = await evaluate(`from decimal import Decimal\nimport math, statistics\nx = 1\nprint(math.sqrt(9), statistics.mean([1,2,3]), Decimal('0.1') + Decimal('0.2'))\nbar_chart({'A':1})`)
  assert.match(result, /^3.0 2 0.3\nA █+ 1$/)
  for (const code of ['print(x)', 'open("/etc/hostname")', 'import socket', 'import os', 'import subprocess',
    'print("x"*20000)', 'print("x"*300000000)', 'print((1).__class__)']) assert.match(await evaluate(code), /^Tool failed/)
  assert.equal(await evaluate('print(sum(i*i for i in range(4)))'), '14')
})

test('both provider protocols pass only structured calls to the sandbox and send results back to the model', async t => {
  for (const webSearch of [true, false]) {
    const name = webSearch ? 'python' : 'calculator'
    const args = webSearch ? { code: 'print(6*7)' } : { expression: '6*7' }
    const fn = { name, arguments: JSON.stringify(args) }
    let count = 0
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const { tools, input, messages } = JSON.parse(init.body)
      assert.deepEqual(tools.map(t => t.function?.name ?? t.name ?? t.type), webSearch ? ['web_search', name] : [name])
      const first = ++count === 1
      if (!first) assert.equal(input?.at(-1).output ?? messages.at(-1).content, webSearch ? '42' : '"42"')
      const item = first ? { type: 'function_call', call_id: 'x', ...fn } : { type: 'message', content: [{ text: 'ok' }] }
      const delta = first ? { tool_calls: [{ index: 0, id: 'x', function: fn }] } : { content: 'ok' }
      const event = webSearch ? { type: 'response.completed', response: { output: [item] } } : { choices: [{ delta }] }
      return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
    })
    const agent = { base: 'https://model.example/v1', webSearch, skills: new Map(), builtins: [name] }
    let result = ''
    for await (const chunk of answer(agent, [{ role: 'user', content: '6*7?' }], AbortSignal.timeout(10_000), () => {})) result += chunk
    assert.equal(result, 'ok')
    assert.equal(count, 2)
    t.mock.restoreAll()
  }
})

test('CPU-bound jobs stop within the budget and leave the sandbox usable', async () => {
  const start = Date.now()
  assert.match(await run('python', { code: 'while True: pass' }), /^Tool (failed|timed out)/)
  assert.ok(Date.now() - start < 11_000)
  assert.equal(await run('python', { code: 'print(42)' }), '42')
})
