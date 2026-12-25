import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
test(
  'Dispatcher reads state, delegates and reports completion in the global log',
  { timeout: 20000 },
  async (t) => {
    const probe = createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const port = probe.address().port
    probe.close()
    const origin = 'http://127.0.0.1:' + port
    mkdirSync('tests/tmp', { recursive: true })
    const dir = mkdtempSync(resolve('tests/tmp/dispatch-'))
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
        const input=params.input[0].text
        let delta='worker result'
        if(input.includes('Диспетчер Forge')){
          const ctx=JSON.parse(input.split('\\n').at(-1))
          delta=JSON.stringify(!ctx.data.length ? {read:[{op:'projects'}]} :
            {actions:[{op:'new',project:ctx.project,agent:'Codex',text:'worker task'}]})
          if(ctx.request==='fresh') delta='history: '+ctx.history.length
          if(ctx.request==='continue')
            delta=JSON.stringify({actions:[{op:'send',id:ctx.history.findLast(r=>r.sid).sid,text:'next'}]})
          if(ctx.request==='invalid')
            delta=JSON.stringify({actions:[{op:'delete',id:ctx.history.at(-1).sid}]})
          send({method:'item/agentMessage/delta',params:{delta:'Checking…'}})
          send({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:delta}}})
        }
        if(input.endsWith('next')) return setTimeout(()=>{
          send({method:'item/agentMessage/delta',params:{delta}})
          send({method:'turn/completed',params:{turn:{status:'completed'}}})
        },500)
        send({method:'item/agentMessage/delta',params:{delta}})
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

    const project = (await api('state')).projects[0].id
    await api('dispatch', {
      op: 'send',
      agent: 'Codex',
      project,
      text: 'delegate',
    })
    let log
    do {
      await new Promise((r) => setTimeout(r, 50))
      log = await api('dispatch')
      assert.ok(!log.rows.some((r) => r.role === 'error'), JSON.stringify(log))
    } while (!log.rows.some((r) => r.role === 'result'))
    assert.equal(log.busy, false)
    const sessions = (await api('state')).sessions
    assert.equal(sessions.length, 1)
    assert.equal(log.rows.at(-1).sid, sessions[0].id)
    assert.equal(log.rows.at(-1).body, 'worker result')
    assert.equal(
      (await api('history', { id: sessions[0].id }))[0].body,
      'worker task',
    )
    assert.equal((await api('dispatch', { before: 2 })).rows.length, 1)
    await api('dispatch', {
      op: 'send',
      agent: 'Codex',
      project,
      text: 'continue',
    })
    do {
      await new Promise((r) => setTimeout(r, 50))
      log = await api('dispatch')
      assert.ok(!log.rows.some((r) => r.role === 'error'), JSON.stringify(log))
    } while (log.rows.filter((r) => r.role === 'result').length < 2)
    assert.equal(
      (await api('history', { id: sessions[0].id })).at(-2).body,
      'next',
    )
    await api('dispatch', {
      op: 'send',
      agent: 'Codex',
      project,
      text: 'invalid',
    })
    while ((await api('dispatch')).busy)
      await new Promise((r) => setTimeout(r, 50))
    assert.equal((await api('dispatch')).rows.at(-1).role, 'error')
    const before = await api('state')
    const id = sessions[0].id
    await api('dispatch',{op:'send',agent:'Codex',project,text:'continue'})
    while ((await api('dispatch')).busy) await new Promise(r=>setTimeout(r,20))
    assert.equal((await api('state')).sessions[0].status,'running')
    const cleared = await api('dispatch',{op:'clear'})
    assert.deepEqual(cleared.rows,[])
    assert.notEqual(cleared.conversation,log.conversation)
    await api('dispatch',{op:'send',agent:'Codex',project,text:'fresh'})
    while ((await api('dispatch')).busy || (await api('state')).sessions[0].status==='running')
      await new Promise(r=>setTimeout(r,20))
    assert.deepEqual((await api('dispatch')).rows.map(r=>r.body),['fresh','history: 0'])
    assert.equal((await api('history',{id})).at(-1).body,'worker result')
    assert.deepEqual((await api('state')).projects,before.projects)
    assert.equal((await api('state')).sessions[0].id,id)
    assert.equal((await api('state')).sessions.length, 1)
  },
)
