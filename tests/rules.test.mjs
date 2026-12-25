import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { run } from '../agents.mjs'

test('Pi receives rules with a message, but not with a slash command', async (t) => {
  const requests = []
  const server = createHttpServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    requests.push(JSON.parse(raw))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish_reason] of [
      [{ role: 'assistant', content: 'mock answer' }, null],
      [{}, 'stop'],
    ])
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'test',
            object: 'chat.completion.chunk',
            created: 123456,
            model: 'mock',
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      )
    res.end('data: [DONE]\n\n')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const local = {
    url: 'http://127.0.0.1:' + server.address().port + '/v1',
    context: 16384,
  }
  const cwd = resolve('tests/tmp', randomUUID())
  mkdirSync(cwd, { recursive: true })
  async function ask(input, rules) {
    const s = { id: randomUUID(), agent: 'Pi', model: 'mock' }
    await new Promise((ok, fail) => {
      const stop = run({
        s,
        local: { ...local, id: s.id },
        cwd,
        dir: cwd,
        input,
        rules,
        emit() {},
        remember() {},
        finish: (err) => {
          clearTimeout(timer)
          err ? fail(Error(err)) : ok()
        },
      })
      const timer = setTimeout(stop, 20000)
    })
  }
  const rules = 'Правила пользователя. Обязательно соблюдай их.\nОбщие правила:\nне трогай build'
  await ask('test-one', rules)
  const first = JSON.stringify(requests[0].messages)
  assert.match(first, /Общие правила:\\nне трогай build/)
  assert.match(first, /test-one/)
  await ask('/compact', rules)
  const second = JSON.stringify(requests[1].messages)
  assert.match(second, /\/compact/)
  assert.doesNotMatch(second, /не трогай build/)
})

test(
  'General and project rules are saved and sent only to their chats',
  { timeout: 20000 },
  async (t) => {
    const probe = createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const port = probe.address().port
    probe.close()
    const origin = 'http://127.0.0.1:' + port
    mkdirSync('tests/tmp', { recursive: true })
    const dir = mkdtempSync(resolve('tests/tmp/rules-'))
    const bin = resolve(dir, 'npm/node_modules/@openai/codex/bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      resolve(bin, 'codex.js'),
      `
    const send = e => console.log(JSON.stringify(e))
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const {id,params} = JSON.parse(line)
      if (id === 1) send({id})
      if (id === 2) send({id, result:{thread:{id:'mock'}}})
      if (id === 3) {
        send({method:'item/agentMessage/delta',params:{delta:params.input[0].text}})
        send({method:'turn/completed',params:{turn:{status:'completed'}}})
      }
    })
  `,
    )
    const child = spawn(process.execPath, ['server.mjs'], {
      env: {
        ...process.env,
        FORGE_PORT: String(port),
        FORGE_DATA: dir,
        APPDATA: dir,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    t.after(() => child.kill())
    await once(child.stdout, 'data')
    async function api(action, body = {}) {
      const r = await fetch(origin + '/' + action, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', 'x-forge': '1' },
        body: JSON.stringify(body),
      })
      const data = await r.json()
      if (!r.ok) throw Error(data.error)
      return data
    }
    async function settle(id) {
      let s
      do {
        await new Promise((r) => setTimeout(r, 40))
        s = (await api('state')).sessions.find((x) => x.id === id)
      } while (s.status === 'running')
      assert.equal(s.status, 'done')
    }
    const project = (await api('state')).projects[0].id
    await api('save-rules', { general: true, rules: 'общее правило' })
    await api('save-rules', { project, rules: 'правило проекта' })
    const state = await api('state')
    assert.equal(state.generalRules, 'общее правило')
    assert.equal(state.projects.find((p) => p.id === project).rules, 'правило проекта')
    const bad = await fetch(origin + '/save-rules', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-forge': '1' },
      body: JSON.stringify({ project, rules: 42 }),
    })
    assert.equal(bad.status, 400)

    const id = await api('new', { project, agent: 'Codex' })
    await api('send', { id, text: 'привет' })
    await settle(id)
    const rows = await api('history', { id })
    assert.equal(rows.find((r) => r.role === 'user').body, 'привет')
    const answer = rows.find((r) => r.role === 'assistant').body
    assert.match(answer, /общее правило/)
    assert.match(answer, /правило проекта/)
    assert.match(answer, /Запрос пользователя:\nпривет/)

    const otherDir = mkdtempSync(resolve('tests/tmp/rules-other-'))
    const other = await api('project', { path: otherDir })
    const otherId = await api('new', { project: other.id, agent: 'Codex' })
    await api('send', { id: otherId, text: 'другой' })
    await settle(otherId)
    const otherAnswer = (await api('history', { id: otherId })).find(
      (r) => r.role === 'assistant',
    ).body
    assert.match(otherAnswer, /общее правило/)
    assert.doesNotMatch(otherAnswer, /правило проекта/)
  },
)
