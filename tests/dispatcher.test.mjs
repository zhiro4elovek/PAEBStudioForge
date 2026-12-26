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
          if(ctx.request==='chain')
            delta=JSON.stringify({actions:[{op:'chain',steps:[
              {project:ctx.project,agent:'Codex',text:'stage one'},
              {project:ctx.project,agent:'Codex',text:'stage two'},
            ]}]})
          if(ctx.request==='chainfail')
            delta=JSON.stringify({actions:[{op:'chain',steps:[
              {project:ctx.project,agent:'Codex',text:'stage three'},
              {project:'nope',agent:'Codex',text:'stage four'},
            ]}]})
          if(ctx.request==='hybrid')
            delta=JSON.stringify({actions:[{op:'new',project:ctx.project,agent:'Codex',model:'lead',text:'hybrid task',team:[{agent:'Codex',model:'helper',count:2}]}]})
          if(ctx.request==='hybridempty')
            delta=JSON.stringify({actions:[{op:'new',project:ctx.project,agent:'Codex',text:'',team:[{agent:'Codex',model:'helper'}]}]})
          if(ctx.request==='invalid')
            delta=JSON.stringify({actions:[{op:'delete',id:ctx.history.at(-1).sid}]})
          send({method:'item/agentMessage/delta',params:{delta:'Checking…'}})
          send({method:'item/completed',params:{item:{type:'agentMessage',phase:'final_answer',text:delta}}})
        }
        if(params.model==='helper') return setTimeout(()=>{
          send({method:'item/agentMessage/delta',params:{delta:'helper report'}})
          send({method:'turn/completed',params:{turn:{status:'completed'}}})
        },50)
        if(params.model==='lead' && input.includes('Этап 1. Проанализируй')) return setTimeout(()=>{
          send({method:'item/agentMessage/delta',params:{delta:'FORGE_TASKS\\nA: helper task'}})
          send({method:'turn/completed',params:{turn:{status:'completed'}}})
        },50)
        if(params.model==='lead' && input.includes('helper report')) return setTimeout(()=>{
          send({method:'item/agentMessage/delta',params:{delta:'hybrid finished'}})
          send({method:'turn/completed',params:{turn:{status:'completed'}}})
        },50)
        if(input.startsWith('stage')) return setTimeout(()=>{
          send({method:'item/agentMessage/delta',params:{delta}})
          send({method:'turn/completed',params:{turn:{status:'completed'}}})
        },200)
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
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    async function waitFor(check, label) {
      for (let n = 0; n < 200; n++) {
        const log = await api('dispatch')
        if (check(log)) return log
        await sleep(50)
      }
      throw Error('Timeout: ' + label)
    }
    await api('dispatch',{op:'send',agent:'Codex',project,text:'chain'})
    const done = await waitFor((x) =>
      x.rows.some((r) => r.body === 'Цепочка завершена'), 'chain done')
    assert.ok(!done.rows.some((r) => r.role === 'error'), JSON.stringify(done))
    assert.equal(done.chain, null)
    const after = (await api('state')).sessions
    assert.equal(after.length, 3)
    const fresh = after.filter((s) => s.id !== id)
    const texts = []
    for (const s of fresh) {
      const h = await api('history', { id: s.id })
      texts.push(h.find((m) => m.role === 'user').body)
    }
    assert.deepEqual(texts.sort(), ['stage one', 'stage two'])
    assert.equal(
      done.rows.filter((r) => r.role === 'result' && fresh.some((s) => s.id === r.sid)).length,
      2,
    )
    await api('dispatch',{op:'send',agent:'Codex',project,text:'chainfail'})
    const failed = await waitFor((x) =>
      x.rows.some((r) => r.body.startsWith('Цепочка остановлена')), 'chain fail')
    assert.equal(failed.chain, null)
    await sleep(400)
    const end = await api('state')
    assert.equal(end.sessions.length, 4)
    const last = end.sessions.find((s) =>
      !after.some((x) => x.id === s.id))
    assert.equal(
      (await api('history', { id: last.id })).find((m) => m.role === 'user').body,
      'stage three',
    )
    await api('dispatch',{op:'send',agent:'Codex',project,text:'hybrid'})
    await waitFor((x) =>
      x.rows.some((r) => r.role === 'result' && r.body === 'hybrid finished'), 'hybrid done')
    const hybrid = end.sessions.length
    const state = await api('state')
    assert.equal(state.sessions.length, hybrid + 1)
    const chat = state.sessions.find((s) => s.title === 'hybrid task')
    assert.ok(chat, JSON.stringify(state.sessions.map((s) => s.title)))
    const h = await api('history', { id: chat.id })
    const tools = h.filter((m) => m.role === 'tool').map((m) => m.body)
    assert.ok(tools.some((b) => b.includes('Доступно помощников: 2')), tools.join('\n'))
    assert.ok(tools.some((b) => b.includes('helper report')), tools.join('\n'))
    await api('dispatch',{op:'send',agent:'Codex',project,text:'hybridempty'})
    await waitFor((x) =>
      x.rows.some((r) => r.role === 'error' && r.body.includes('Гибрид и совет запускаются')), 'hybrid empty')
    assert.equal((await api('state')).sessions.length, hybrid + 1)
  },
)
