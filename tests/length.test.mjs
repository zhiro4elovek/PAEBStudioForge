import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { resolve, join } from 'node:path'
import { mkdirSync, readFileSync } from 'node:fs'
import { run } from '../agents.mjs'

// Модель тратит весь лимит вывода на рассуждение: Forge объясняет причину,
// а не пишет «Агент завершился без ответа».
test('Pi reports an output limit hit without an answer', async (t) => {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    requests.push(JSON.parse(raw))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [
      [{ role: 'assistant', reasoning_content: 'thinking a lot' }, null],
      [{}, 'length'],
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
  const local = { url: 'http://127.0.0.1:' + server.address().port + '/v1', context: 131072, id: s.id }
  const cwd = resolve('tests/tmp', s.id)
  mkdirSync(cwd, { recursive: true })
  const err = await new Promise((ok) => {
    const stop = run({
      s, local, cwd, dir: cwd, input: 'start-task',
      emit: () => {},
      remember: () => {},
      finish: (err) => {
        clearTimeout(timer)
        ok(err)
      },
    })
    const timer = setTimeout(stop, 20000)
  })
  const profile = JSON.parse(readFileSync(join(cwd, 'profiles', s.id, 'models.json'), 'utf8'))
  assert.equal(profile.providers.forge.models[0].maxTokens, 65536)
  assert.match(err, /лимит вывода \(65536 токенов\)/)
  assert.equal(requests.length, 1)
})
