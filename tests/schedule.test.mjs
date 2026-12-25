import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'

test('Schedule writes to a stopped chat and skips a busy one', { timeout: 40000 }, async (t) => {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  probe.close()
  const origin = 'http://127.0.0.1:' + port
  mkdirSync('tests/tmp', { recursive: true })
  const dir = mkdtempSync(resolve('tests/tmp/schedule-'))
  const bin = resolve(dir, 'npm/node_modules/@openai/codex/bin')
  mkdirSync(bin, { recursive: true })
  // Запрос «долго» не завершается, остальные получают ответ сразу.
  writeFileSync(resolve(bin, 'codex.js'), `
    const send = e => console.log(JSON.stringify(e))
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const {id,params} = JSON.parse(line)
      if (id === 1) send({id})
      if (id === 2) send({id, result:{thread:{id:'mock'}}})
      if (id === 3 && params.input[0].text !== 'долго') {
        send({method:'item/agentMessage/delta',params:{delta:'готово'}})
        send({method:'turn/completed',params:{turn:{status:'completed'}}})
      }
    })
  `)
  const child = spawn(process.execPath, ['server.mjs'], {
    env: { ...process.env, FORGE_PORT: String(port), FORGE_DATA: dir, APPDATA: dir },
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
  const users = async (id) =>
    (await api('history', { id })).filter((r) => r.role === 'user').map((r) => r.body)

  const project = (await api('state')).projects[0].id
  const idle = await api('new', { project, agent: 'Codex' })
  const busy = await api('new', { project, agent: 'Codex' })
  await api('send', { id: busy, text: 'долго' })
  await assert.rejects(api('schedule', { id: 'нет', minutes: 30, text: 'x' }), /не найдена/)
  await assert.rejects(api('schedule', { id: idle, minutes: 0, text: 'x' }), /Частота/)
  await assert.rejects(api('schedule', { id: idle, minutes: 30, text: ' ' }), /текст/)
  for (const id of [idle, busy]) await api('schedule', { id, minutes: 30, text: 'продолжай' })
  assert.deepEqual(await users(idle), [])

  // Срок наступил: переводим его в прошлое вместо ожидания 30 минут.
  const db = new DatabaseSync(resolve(dir, 'forge.sqlite'))
  db.exec('PRAGMA busy_timeout=3000; UPDATE schedules SET next=0')
  db.close()
  while (!(await users(idle)).length) await new Promise((r) => setTimeout(r, 200))
  await new Promise((r) => setTimeout(r, 6000))
  assert.deepEqual(await users(idle), ['продолжай'])
  assert.deepEqual(await users(busy), ['долго'])
  const { schedules } = await api('state')
  assert.ok(schedules.every((x) => x.next > Date.now() + 29 * 60000))

  await api('schedule-delete', { id: busy })
  await api('delete', { id: idle })
  assert.deepEqual((await api('state')).schedules, [])
  await api('stop', { id: busy })
})
