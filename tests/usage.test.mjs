import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { createServer } from 'node:net'

test(
  'Codex live totals stay isolated and survive restart',
  { timeout: 12000 },
  async (t) => {
    const probe = createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const port = probe.address().port
    probe.close()
    const origin = 'http://127.0.0.1:' + port
    mkdirSync('tests/tmp', { recursive: true })
    const dir = mkdtempSync(resolve('tests/tmp/usage-'))
    const bin = resolve(dir, 'npm/node_modules/@openai/codex/bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      resolve(bin, 'codex.js'),
      `
    const send = e => console.log(JSON.stringify(e))
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const {id,params} = JSON.parse(line)
      if (id === 1) send({id})
      if (id === 2) {
        if (params.sandbox !== 'danger-full-access' || params.approvalPolicy !== 'never')
          throw Error('access differs from regular session')
        send({id, result:{thread:{id:'mock'}}})
      }
      if (id === 3) {
        const worker = params.model === 'helper'
        if (!worker && (params.effort !== 'high' || params.model !== 'mock')) throw Error('settings missing')
        const text = params.input[0].text
        const n = worker ? (text.includes('Предыдущий отчёт') ? 2 : 1)
          : text.includes('Этап 2.') ? 3 : text.includes('Этап 1.') ? 2 : 1
        for (const inputTokens of [n*20-15, n*20]) send({
          method:'thread/tokenUsage/updated',
          params:{threadId:'mock',tokenUsage:{total:{inputTokens,outputTokens:n*3}}}
        })
        send({method:'item/agentMessage/delta',params:{delta:!worker && n===2 ? 'A: READ | code\\nB: READ | tests' : 'ok'}})
        send({method:'turn/completed',params:{turn:{status:'completed'}}})
      }
    })
  `,
    )
    let child
    function start() {
      child = spawn(process.execPath, ['server.mjs'], {
        env: {
          ...process.env,
          FORGE_PORT: String(port),
          FORGE_DATA: dir,
          APPDATA: dir,
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      return once(child.stdout, 'data')
    }
    t.after(() => child.kill())
    async function api(action, body = {}) {
      const r = await fetch(origin + '/' + action, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', 'x-forge': '1' },
        body: JSON.stringify(body),
      })
      assert.ok(r.ok)
      return r.json()
    }
    await start()
    const project = (await api('state')).projects[0].id
    const id = await api('new', { project, agent: 'Codex' })
    const other = await api('new', { project, agent: 'Codex' })
    const stream = await fetch(origin + '/events', {
      headers: { 'sec-fetch-site': 'same-origin' },
    })
    await api('settings', { id, model: 'mock', effort: 'high' })
    await api('send', { id, text: 'hello' })
    let events = ''
    for await (const chunk of stream.body) {
      events += Buffer.from(chunk).toString()
      if (
        events.includes('"inputTokens":20') &&
        (await api('state')).sessions.some(
          (s) => s.id === id && s.status === 'done',
        )
      )
        break
    }
    assert.match(events, /"inputTokens":5/)
    const exit = once(child, 'exit')
    await api('shutdown')
    await exit
    await start()
    const { sessions } = await api('state')
    const s = sessions.find((s) => s.id === id)
    assert.equal(s.effort, 'high')
    assert.equal(s.model, 'mock')
    assert.equal(s.inputTokens, 20)
    assert.equal(s.outputTokens, 3)
    assert.equal(sessions.find((s) => s.id === other).inputTokens, null)
    assert.equal((await api('usage',{id})).rows[0].inputTokens,20)
    const team = Array(2).fill({agent:'Codex',model:'helper'})
    await api('send',{id,team,text:'hybrid'})
    let current
    do {
      await new Promise(r=>setTimeout(r,40))
      current = (await api('state')).sessions.find(x=>x.id===id)
    } while (current.status === 'running')
    assert.equal(current.status,'done')
    assert.equal(current.inputTokens,60)
    assert.equal(current.outputTokens,9)
    assert.equal(current.workerInput,80)
    assert.equal(current.workerOutput,12)
    const { rows } = await api('usage',{id})
    assert.deepEqual(rows.map(r => [r.slot,r.phase,r.inputTokens,r.outputTokens]),[
      [0,'plan',20,3],[0,'final',20,3],
      [1,'work',20,3],[1,'retry',20,3],
      [2,'work',20,3],[2,'retry',20,3],
      [0,'chat',20,3],
    ])
    assert.deepEqual((await api('usage',{id:other})).rows,[])
  },
)
