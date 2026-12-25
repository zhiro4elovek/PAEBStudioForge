import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { mkdirSync } from 'node:fs'
import { run } from '../agents.mjs'

test('Pi uses local endpoint and resumes after exit', async (t) => {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    requests.push(JSON.parse(raw))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [
      [{ role: 'assistant', content: 'mock answer' }, null],
      [{}, 'stop'],
    ]) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'test',
            object: 'chat.completion.chunk',
            created: 123456,
            model: 'mock',
            usage: finish_reason ? { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } : undefined,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      )
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const s = { id: randomUUID(), agent: 'Pi', model: 'mock' }
  const local = {
    url: 'http://127.0.0.1:' + server.address().port + '/v1',
    context: 16384,
    id: s.id,
  }
  const cwd = resolve('tests/tmp', s.id)
  mkdirSync(cwd, { recursive: true })
  for (const input of ['test-one', 'test-two']) {
    let result = '', totals
    await new Promise((ok, fail) => {
      const stop = run({
        s,
        local,
        cwd,
        dir: cwd,
        input,
        emit: (role, msg) => (result += msg),
        usage: (inputTokens, outputTokens) => { totals = { inputTokens, outputTokens } },
        remember: () => {},
        finish: (err) => {
          clearTimeout(timer)
          err ? fail(Error(err)) : ok()
        },
      })
      const timer = setTimeout(stop, 20000)
    })
    assert.equal(result, 'mock answer')
    const turns = requests.length
    assert.deepEqual(totals, { inputTokens: 12 * turns, outputTokens: 3 * turns })
    Object.assign(s, totals)
  }
  assert.match(JSON.stringify(requests[1].messages), /test-one/)
  const leader = { ...s, id: randomUUID() }
  const normal = requests[0].tools.map(t => t.function.name).sort()
  assert.ok(normal.includes('write') && normal.includes('bash'))
  for (const mode of ['planning', 'team', 'worker']) {
    await new Promise((resolve, reject) => {
      const stop = run({
        s: mode === 'worker' ? { ...s, id: randomUUID() } : leader, cwd, dir: cwd, local,
        [mode]: true, input: 'inspect', emit() {}, remember() {},
        finish(err) {
          clearTimeout(timer)
          err ? reject(Error(err)) : resolve()
        },
      })
      const timer = setTimeout(stop, 20000)
    })
    const tools = (requests.at(-1).tools || []).map(t => t.function.name).sort()
    assert.deepEqual(tools, normal)
  }
})
