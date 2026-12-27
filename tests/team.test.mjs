import test from 'node:test'
import assert from 'node:assert/strict'
import { runTeam, inspectionLog, resolveTeam } from '../team.mjs'
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'

const pi = {agent:'Pi', provider:'cascade', model:'nemotron-cascade-3'}
test('repair empty A without swallowing B and launch only the corrected plan', async () => {
  const phases = [], jobs = [], prompts = []
  const result = await new Promise(finish => runTeam({
    s:{}, team:[pi,pi], cwd:'example', input:'original', finish, emit(){},
    meter(slot, phase) { phases.push(phase) },
  }, c => {
    prompts.push(c.input)
    if (c.phase === 'replan') c.emit('assistant','1. **А** — first\n- **B:** second')
    else if (c.planning) c.emit('assistant','A:\nB: old')
    else if (c.worker) {
      jobs.push(c.input.split('\n').at(-1))
      c.emit('assistant','done')
    }
    c.finish()
  }))
  assert.equal(result,'')
  assert.match(prompts[1],/исполнителей A\./)
  assert.deepEqual(phases,['plan','replan','work','work','final'])
  assert.deepEqual(jobs,['first','second'])
})
test('unusable plan or planner failure falls back to the leader with original request', async () => {
  for (const failed of [false,true]) {
    const calls = []
    let answer = ''
    const result = await new Promise(finish => runTeam({
      s:{}, team:[pi], cwd:'example', input:'original', finish,
      emit(role,text){ if (role==='assistant') answer += text },
    }, c => {
      calls.push(c)
      if (c.planning && failed) return c.finish('offline')
      c.emit('assistant',c.planning ? 'план без заданий' : 'выполнено')
      c.finish()
    }))
    assert.equal(result,'')
    assert.equal(calls.length,3)
    assert.ok(!calls.some(c=>c.worker))
    assert.match(calls[2].input,/самостоятельно.*original/s)
    assert.equal(answer,'выполнено')
  }
})
test('worktree permission is explicit, leader-only and scoped to one request', async () => {
  for (const allowWorktree of [undefined,true,false,'true']) {
    const prompts = []
    const result = await new Promise(finish => {
      runTeam({s:{agent:'Codex'},cwd:'example',team:[pi],input:'test',allowWorktree,emit(){},finish}, c => {
        prompts.push(c.input)
        queueMicrotask(()=>{
          c.emit('assistant',c.planning ? 'A: check' : 'ok')
          c.finish()
        })
        return ()=>{}
      })
    })
    assert.equal(result,'')
    assert.equal(prompts.length,3)
    for (const p of prompts) assert.match(p,/копирование проекта запрещены/)
    if (allowWorktree === true) {
      assert.match(prompts[0],/создать одно Git worktree/)
      assert.match(prompts[1],/вправе только ведущий/)
      assert.match(prompts[2],/Новых деревьев не создавай/)
    } else for (const p of prompts) assert.match(p,/Git worktree запрещён/)
  }
})
test('free assignments forward the leader instruction without imposing a tool policy', async () => {
  const task = 'Run the project export with the configured MCP tool'
  const result = await new Promise(finish => {
    runTeam({s:{agent:'Codex'},cwd:'example',team:[pi],input:'export',emit(){},finish}, c => {
      queueMicrotask(()=>{
        if (c.planning) c.emit('assistant','A: ' + task)
        else if (c.worker) {
          assert.ok(c.input.endsWith(task))
          assert.doesNotMatch(c.input,/Ничего не меняй|Менять можно только|только чтение/)
          c.emit('assistant','export complete')
        } else assert.match(c.input,/export complete/)
        c.finish()
      })
      return ()=>{}
    })
  })
  assert.equal(result,'')
})
test('edit jobs serialize shared assets, run separate assets concurrently and retry missing changes', async () => {
  mkdirSync('tests/tmp',{recursive:true})
  const cwd = mkdtempSync(resolve('tests/tmp/write-'))
  const events = []
  const result = await new Promise(finish => {
    runTeam({s:{agent:'Codex'},cwd,team:[pi,pi,pi],input:'modify',emit(){},finish}, c => {
      if (c.planning) queueMicrotask(()=>{
        c.emit('assistant','A: EDIT | one.fbx | first\nB: EDIT | ./one.fbx | second\nC: EDIT | two.fbx | third')
        c.finish()
      })
      else if (c.worker) {
        assert.equal(c.writable, undefined)
        const job = c.input.split('\n').at(-1)
        events.push(job)
        setImmediate(()=>{
          if(job==='first') writeFileSync(resolve(cwd,'one.fbx'),Buffer.from([0,1]))
          if(job==='second') writeFileSync(resolve(cwd,'one.fbx'),Buffer.from([0,1,2]))
          c.emit('assistant',job==='third'?'false success':'done')
          c.finish()
        })
      } else queueMicrotask(()=>{
        assert.match(c.input,/"changed":\["one.fbx"\]/)
        assert.doesNotMatch(c.input,/false success/)
        c.finish()
      })
      return ()=>{}
    })
  })
  assert.equal(result,'')
  assert.deepEqual(events,['first','third','second','third'])
})
async function start(team = [pi,pi]) {
  const calls = []
  let done
  const result = new Promise(resolve => { done = resolve })
  const stop = runTeam({
    s: {agent:'Codex'}, team, cwd:'example', input:'task',
    emit() {}, finish:done,
  }, config => {
    calls.push(config)
    return () => config.finish('cancel')
  })
  calls[0].emit('assistant','A: READ | code\nB: READ | tests\nC: READ | review\nD: READ | docs')
  calls[0].finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length,team.length+1)
  assert.equal(new Set(calls.slice(1).map(c=>c.s.id)).size,team.length)
  for(const c of calls.slice(1)) {
    assert.equal(c.worker,true)
    assert.equal(c.cwd,'example')
  }
  return { calls, stop, result }
}
test('team joins both reports before leader review', async () => {
  const {calls,result} = await start()
  calls[2].onInspection('read',{path:'mesh.cpp'},'return bounds;',false)
  calls[2].emit('assistant','second report mesh.cpp return bounds;')
  calls[2].finish()
  assert.equal(calls.length,3)
  calls[1].onInspection('read',{path:'size.cpp'},'return size;',false)
  calls[1].emit('assistant','first report size.cpp return size;')
  calls[1].finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(calls[3].input,/first report.*second report/s)
  assert.equal(calls[3].s.agent,'Codex')
  calls[3].finish()
  assert.equal(await result,'')
})
test('skip guesses, retry once and hand unresolved tasks to leader', async () => {
  const { calls, result } = await start()
  for (const i of [1,2,3,4]) {
    if (i % 2 === 0) calls[i].onInspection('find',{},'mesh.cpp',false)
    calls[i].emit('assistant','guess: SetActorScale3D(0.01)')
    calls[i].finish()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(calls[1].s.id,calls[3].s.id)
  assert.equal(calls[5].s.agent,'Codex')
  assert.doesNotMatch(calls[5].input,/SetActorScale3D/)
  assert.match(calls[5].input,/rejected/)
  calls[5].finish()
  assert.equal(await result,'')
})
test('binary data, failed reads, invented lines and empty searches are insufficient', () => {
  const log = inspectionLog()
  log.record('read',{path:'mesh.uasset'},'return size;',false)
  log.record('read',{path:'mesh.cpp'},'return size;',true)
  log.record('grep',{},'No matches found',false)
  assert.ok(log.verify('mesh.uasset mesh.cpp return size; No matches found').error)
  log.record('read',{path:'mesh.cpp'},'return bounds;',false)
  assert.ok(log.verify('mesh.cpp return size;').error)
  assert.equal(log.verify('mesh.cpp return bounds;').path,'mesh.cpp')
})
test('cancel stops both workers and skips final turn', async () => {
  const {calls,stop,result} = await start()
  stop()
  assert.ok(await result)
  assert.equal(calls.length,3)
})
const tick = () => new Promise(resolve => setImmediate(resolve))
test('timeout settles even without cancellation callback and ignores late messages', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const calls = []
  let cancelled = 0
  const result = new Promise(finish => {
    runTeam({s:{},team:[pi],cwd:'example',input:'test',finish,emit(){}}, c => {
      calls.push(c)
      return () => { cancelled++ }
    })
  })
  calls[0].emit('assistant','A: task')
  calls[0].finish()
  await tick()
  t.mock.timers.tick(600000)
  await tick()
  assert.match(calls[2].input,/Тайм-аут/)
  calls[1].emit('assistant','late')
  calls[1].finish()
  t.mock.timers.tick(90000)
  await tick()
  assert.equal(cancelled,2)
  assert.ok(calls[3].worker)
  calls[3].emit('assistant','success')
  calls[3].finish()
  await tick()
  assert.match(calls[4].input,/success/)
  assert.doesNotMatch(calls[4].input,/late/)
  calls[4].finish()
  assert.equal(await result,'')
})
test('leader diagnoses failures serially and reviews even total failure', async () => {
  const {calls,result} = await start()
  calls[1].finish('failed A')
  await tick()
  assert.match(calls[3].input,/failed A/)
  calls[2].finish('failed B')
  await tick()
  assert.equal(calls.length,4)
  calls[3].emit('assistant','use fallback')
  calls[3].finish()
  await tick()
  const retry = calls.find(c => c.worker && c.input.includes('use fallback'))
  assert.ok(retry)
  retry.finish('still down')
  calls.find(c => c.recovery==='recoverB').finish('review unavailable')
  await tick()
  calls.at(-1).finish('offline')
  await tick()
  for (const msg of ['failed A','failed B','still down','review unavailable','offline'])
    assert.ok(calls.at(-1).input.includes(msg))
  assert.equal(calls.length,8)
  calls.at(-1).finish()
  assert.equal(await result,'')
})
test('synchronous launch error, empty response and BLOCKED trigger recovery', async () => {
  for (const problem of ['spawn failed','','BLOCKED missing file']) {
    let attempts = 0, final, retry
    const result = await new Promise(finish => {
      runTeam({s:{},team:[pi],cwd:'example',input:'test',finish,emit(){}}, c => {
        if (c.planning) c.emit('assistant','A: task')
        else if (c.recovery) c.emit('assistant','check disk')
        else if (c.worker && !attempts++) {
          if (problem==='spawn failed') throw Error(problem)
          c.emit('assistant',problem)
        } else if (c.worker) {
          retry = c.input
          c.emit('assistant','done')
        } else final = c.input
        c.finish()
        return () => {}
      })
    })
    assert.equal(result,'')
    assert.match(retry,/check disk/)
    assert.ok(final.includes(problem || 'без отчёта'))
    assert.match(final,/done/)
  }
})
test('stop cancels recovery and queued turns', async () => {
  const {calls,stop,result} = await start()
  calls[1].finish('failed')
  calls[2].finish('failed')
  await tick()
  assert.equal(calls.length,4)
  stop()
  assert.match(await result,/пользователем/)
  assert.equal(calls.length,4)
})
test('mixed teams preserve order, isolate profile credentials and enforce count', async () => {
  const custom = {agent:'Pi', provider:'custom', model:'my-model'}
  const models = [pi, {...custom,url:'http://localhost'}]
  const members = [pi, {agent:'Codex',model:''}, custom, {agent:'Claude',model:'sonnet'}]
  for (const invalid of [[], Array(31).fill(pi), [{...pi,model:'missing'}], [{agent:'Claude',model:'--help'}]])
    assert.throws(()=>resolveTeam(invalid,models))
  assert.equal(resolveTeam('cascade',models).length,2)
  for (let count=1; count<=4; count++) {
    const team = resolveTeam(members.slice(0,count),models,()=>({key:'private'}))
    const {calls,stop,result} = await start(team)
    for (const [i,c] of calls.slice(1).entries()) {
      assert.equal(c.s.agent,members[i].agent)
      assert.equal(c.s.model,members[i].model)
      assert.equal(c.local?.key,i===2?'private':undefined)
      assert.ok(!c.input.includes('private'))
    }
    stop()
    await result
  }
})

test('thirty helpers use two-letter keys after Z', async () => {
  const jobs = [], sessions = new Set()
  const team = Array(30).fill(pi)
  const keys = ['A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P','Q','R','S','T','U','V','W','X','Y','Z','AA','AB','AC','AD']
  const error = await new Promise(finish => runTeam({
    team, s:{}, cwd:'.', input:'all', finish, emit(){},
  }, c => {
    if (c.planning) c.emit('assistant', keys.map(k => k + ': task-' + k).join('\n'))
    else if (c.worker) {
      sessions.add(c.s.id)
      jobs.push(c.input.split('\n').at(-1))
      c.emit('assistant','done')
    }
    c.finish()
  }))
  assert.equal(error,'')
  assert.equal(jobs.length,30)
  assert.equal(sessions.size,30)
  assert.deepEqual(jobs,keys.map(k => 'task-' + k))
})

test('SOLO uses no workers even with four available', async () => {
  const phases = []
  const error = await new Promise(finish => runTeam({
    team:Array(4).fill(pi), s:{}, cwd:'.', input:'simple', finish, emit(){},
    meter(slot,phase){ phases.push([slot,phase]) },
  }, c => {
    c.emit('assistant', c.planning ? 'SOLO' : 'done')
    c.finish()
  }))
  assert.equal(error,'')
  assert.deepEqual(phases,[[0,'plan'],[0,'final']])
})

test('leader selects B, then adds A and continues B with isolated live events', async () => {
  const events = [], jobs = [], reviews = [], output = [], usage = new Set()
  const error = await new Promise(finish => runTeam({
    team:[pi,{agent:'Claude',model:'test'},pi], s:{}, cwd:'.', input:'request', finish,
    emit(role,text){
      if (role === 'assistant') output.push(text)
      if (text.startsWith('ForgeWorker\n')) events.push(JSON.parse(text.split('\n')[1]))
    },
    meter(slot,phase){
      const key = slot + phase
      assert.ok(!usage.has(key))
      usage.add(key)
    },
  }, c => {
    if (c.planning) c.emit('assistant','FORGE_TASKS\nB: inspect')
    else if (c.worker) {
      const name = c.input.split('\n').at(-1)
      jobs.push([name,c.s.id,c.s.native])
      c.remember(name)
      c.emit('tool','read\n' + name)
      c.emit('assistant','result-' + name)
    } else {
      reviews.push(c.input)
      if (reviews.length === 1) {
        c.emit('assistant','FORGE_')
        c.emit('assistant','TASKS\nA: verify\nB: revise')
      } else c.emit('assistant','finished')
    }
    c.finish()
  }))
  assert.equal(error,'')
  assert.deepEqual(jobs.map(j=>j[0]),['inspect','verify','revise'])
  assert.equal(jobs[0][1],jobs[2][1])
  assert.equal(jobs[2][2],'inspect')
  assert.notEqual(jobs[0][1],jobs[1][1])
  assert.match(reviews[0],/result-inspect/)
  assert.match(reviews[1],/result-verify.*result-revise/s)
  assert.deepEqual(output,['finished'])
  for (const [name,id] of jobs) {
    assert.ok(events.some(e=>e.detail==='read\n'+name && e.id===id))
    assert.ok(events.some(e=>e.result==='result-'+name && e.id===id))
  }
})

test('quoted commands in ordinary replies never schedule work', async () => {
  const reply = 'Example:\nFORGE_TASKS\nA: quoted'
  let output = ''
  const error = await new Promise(finish => runTeam({
    team:[pi], s:{}, cwd:'.', input:'explain', finish,
    emit(role,text){ if (role === 'assistant') output += text },
  }, c => {
    assert.ok(!c.worker)
    c.emit('assistant',c.planning ? 'SOLO' : reply)
    c.finish()
  }))
  assert.equal(error,'')
  assert.equal(output,reply)
})

test('command after progress notes and tool calls schedules helpers', async () => {
  const jobs = [], prompts = []
  let output = '', turns = 0
  const error = await new Promise(finish => runTeam({
    team:[pi,pi], s:{}, cwd:'.', input:'request', finish,
    emit(role,text){ if (role === 'assistant') output += text },
  }, c => {
    if (c.planning) c.emit('assistant','SOLO')
    else if (c.worker) {
      jobs.push(c.input.split('\n').at(-1))
      c.emit('assistant','report')
    } else {
      prompts.push(c.input)
      if (!turns++) {
        c.emit('assistant','Checking. ')
        c.emit('tool','Bash\nls')
        c.emit('assistant','FORGE_')
        c.emit('assistant','TASKS\nA: first')
        c.emit('tool','Bash\npwd')
        c.emit('assistant','FORGE_TASKS\nB: second')
      } else c.emit('assistant','finished')
    }
    c.finish()
  }))
  assert.equal(error,'')
  assert.deepEqual(jobs,['first','second'])
  assert.equal(output,'Checking. finished')
  assert.match(prompts[1],/report/)
  for (const p of prompts) {
    assert.doesNotMatch(p,/Не запускай дополнительных агентов/)
    assert.match(p,/отдай следующую группу заданий помощникам/)
  }
})

test('rounds are limited and the last turn cannot assign', async () => {
  let turns = 0, last = ''
  const error = await new Promise(finish => runTeam({
    team:[pi], s:{}, cwd:'.', input:'request', finish, emit(){},
  }, c => {
    if (!c.worker && !c.planning) { turns++; last = c.input }
    c.emit('assistant', c.worker ? 'report' : 'FORGE_TASKS\nA: again')
    c.finish()
  }))
  assert.equal(error,'')
  assert.equal(turns,21)
  assert.match(last,/Лимит раундов исчерпан/)
})

test('command in a separate message without tool calls schedules helpers', async () => {
  const jobs = [], workers = []
  let output = '', turns = 0
  const error = await new Promise(finish => runTeam({
    team:[pi], s:{}, cwd:'.', input:'request', finish,
    emit(role,text){
      if (role === 'assistant') output += text
      if (text.startsWith('ForgeWorker\n')) workers.push(text)
    },
  }, c => {
    const say = text => { c.onMessage(); c.emit('assistant',text) }
    if (c.planning) { say('No split needed.'); say('SOLO') }
    else if (c.worker) {
      jobs.push(c.input.split('\n').at(-1))
      say('checked.')
      say('report')
    } else if (!turns++) { say('Next step.'); say('FORGE_TASKS\nA: first') }
    else say('finished')
    c.finish()
  }))
  assert.equal(error,'')
  assert.deepEqual(jobs,['first'])
  assert.equal(turns,2)
  assert.equal(output,'Next step.finished')
  assert.ok(workers.some(e => e.includes('checked.\\n\\nreport')))
})
