import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { mkdirSync } from 'node:fs'
import { run } from '../agents.mjs'

// Сообщение во время ответа Pi попадает в тот же запуск, без остановки.
test('Pi takes a message sent while it is answering', async (t) => {
  const requests = []
  let answering
  const started = new Promise((r) => (answering = r))
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    requests.push(JSON.parse(raw))
    const first = requests.length === 1
    if (first) {
      answering()
      await new Promise((r) => setTimeout(r, 1500))
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [
      [{ role: 'assistant', content: first ? 'first' : 'second' }, null],
      [{}, 'stop'],
    ])
      res.write('data: ' + JSON.stringify({
        id: 'test', object: 'chat.completion.chunk', created: 1, model: 'mock',
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n')
    res.end('data: [DONE]\n\n')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const s = { id: randomUUID(), agent: 'Pi', model: 'mock' }
  const local = { url: 'http://127.0.0.1:' + server.address().port + '/v1', context: 16384, id: s.id }
  const cwd = resolve('tests/tmp', s.id)
  mkdirSync(cwd, { recursive: true })
  let said = ''
  const rest = await new Promise((ok, fail) => {
    const stop = run({
      s, local, cwd, dir: cwd, input: 'start-task',
      emit: (role, msg) => role === 'assistant' && (said += msg),
      remember: () => {},
      finish: (err, rest) => {
        clearTimeout(timer)
        err ? fail(Error(err)) : ok(rest)
      },
    })
    const timer = setTimeout(stop, 20000)
    started.then(() => assert.equal(stop.steer({ text: 'steer-note', images: [] }), true))
  })
  assert.deepEqual(rest, [])
  assert.equal(requests.length, 2)
  assert.match(JSON.stringify(requests[1].messages), /steer-note/)
  assert.equal(said, 'firstsecond')
})
